import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QaSemanticCache, isQaCacheEntrySafe } from './qa-cache.js';
import {
  resolveUnresolvedFieldsBatch,
  validateDecision,
  type UnresolvedPageField,
} from './llm-field-resolver.js';

void test('TKT-1003: validateDecision rejects out-of-bounds indices, low confidence, and multi-select on radio', () => {
  const radioField: UnresolvedPageField = {
    fieldKey: 'q_vet',
    label: 'Veteran status',
    controlType: 'radio',
    required: true,
    options: ['I am a veteran', 'I am not a protected veteran', 'Decline to state'],
  };

  assert.equal(
    validateDecision(
      {
        fieldKey: 'q_vet',
        action: 'select_indices',
        optionIndices: [5],
        groundedSource: 'eeo.veteranStatus',
        confidence: 0.9,
      },
      radioField
    ),
    null
  );

  assert.equal(
    validateDecision(
      {
        fieldKey: 'q_vet',
        action: 'select_indices',
        optionIndices: [1],
        groundedSource: 'eeo.veteranStatus',
        confidence: 0.5,
      },
      radioField
    ),
    null
  );

  const clampedRadio = validateDecision(
    {
      fieldKey: 'q_vet',
      action: 'select_indices',
      optionIndices: [1, 2],
      groundedSource: 'eeo.veteranStatus',
      confidence: 0.92,
    },
    radioField
  );
  assert.deepEqual(clampedRadio?.optionIndices, [1]);

  const multiCheckbox: UnresolvedPageField = {
    fieldKey: 'q_exp',
    label: 'Areas of expertise',
    controlType: 'checkbox',
    required: true,
    options: ['Backend', 'Frontend', 'Distributed Systems', 'Cooking'],
  };
  const checked = validateDecision(
    {
      fieldKey: 'q_exp',
      action: 'select_indices',
      optionIndices: [0, 2, 0, 99],
      groundedSource: 'professional.skills',
      confidence: 0.88,
    },
    multiCheckbox
  );
  assert.deepEqual(checked?.optionIndices, [0, 2]);
});

void test('TKT-1003: resolveUnresolvedFieldsBatch fails over across providers, caches high-confidence hits, and skips park_human_only cache', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkt-1003-cache-'));
  const cache = new QaSemanticCache(path.join(tmpDir, 'qa-cache.sqlite'));
  try {
    const profile = {
      personal: { city: 'Bengaluru', state: 'Karnataka', country: 'India' },
      professional: { skills: ['TypeScript', 'Node.js'], noticePeriodDays: 0 },
    };
    const fields: UnresolvedPageField[] = [
      {
        fieldKey: 'f_oci',
        label: 'Are you an Overseas Citizen of India (OCI) cardholder?',
        controlType: 'radio',
        required: true,
        options: ['Yes', 'No'],
      },
      {
        fieldKey: 'f_loom',
        label: 'Share a Loom video explaining your latest system',
        controlType: 'text',
        required: true,
        options: [],
      },
    ];

    let groqCalled = 0;
    const first = await resolveUnresolvedFieldsBatch({
      profile,
      jobContext: { company: 'Acme', ats: 'lever' },
      fields,
      cache,
      providersOverride: [
        {
          name: 'gemini',
          run: () => Promise.reject(new Error('Gemini HTTP 429')),
        },
        {
          name: 'groq',
          run: () => {
            groqCalled++;
            return Promise.resolve([
              {
                fieldKey: 'f_oci',
                action: 'select_indices',
                optionIndices: [1],
                groundedSource: 'personal.country=India',
                confidence: 0.96,
              },
              {
                fieldKey: 'f_loom',
                action: 'park_human_only',
                groundedSource: 'requires_video_recording',
                confidence: 0.99,
              },
            ]);
          },
        },
      ],
    });

    assert.equal(groqCalled, 1);
    assert.equal(first.providerUsed, 'groq');
    assert.equal(first.llmCalls, 2);
    assert.equal(first.cacheHits, 0);
    assert.deepEqual(first.decisions.get('f_oci')?.optionIndices, [1]);
    assert.equal(first.decisions.get('f_loom')?.action, 'park_human_only');

    // Second run with only cached f_oci should hit SQLite at 0 LLM calls.
    const second = await resolveUnresolvedFieldsBatch({
      profile,
      jobContext: { company: 'OtherCo', ats: 'lever' },
      fields: [fields[0]!],
      cache,
      providersOverride: [
        {
          name: 'gemini',
          run: () => Promise.reject(new Error('Should not be called on cache hit')),
        },
      ],
    });
    assert.equal(second.cacheHits, 1);
    assert.equal(second.llmCalls, 0);
    assert.equal(second.providerUsed, 'cache');
    assert.deepEqual(second.decisions.get('f_oci')?.optionIndices, [1]);
    assert.equal(cache.stats().entries, 1);
    assert.equal(cache.stats().totalHits, 2);

    // Poisoned/generic/SMS-opt-in/missing-website entries must never persist or replay
    assert.equal(isQaCacheEntrySafe('Personal Details — Field', ['Yearly', 'Monthly'], { fieldKey: 'g', action: 'select_indices', optionIndices: [0], groundedSource: 'x', confidence: 0.99 }), false);
    assert.equal(isQaCacheEntrySafe('Would you like to opt in to text messaging?*', ['Yes', 'No'], { fieldKey: 's', action: 'select_indices', optionIndices: [0], groundedSource: 'x', confidence: 0.99 }), false);
    assert.equal(isQaCacheEntrySafe('Website', [], { fieldKey: 'w', action: 'fill_text', textValue: 'None', groundedSource: 'x', confidence: 0.99 }), false);
    assert.equal(isQaCacheEntrySafe('Strong expertise in python programming language*', ['Yes', 'No'], { fieldKey: 'p', action: 'select_indices', optionIndices: [1], groundedSource: 'x', confidence: 0.99 }), false);
    assert.equal(isQaCacheEntrySafe('Why do you want to work at Glass?*', [], { fieldKey: 'e', action: 'fill_text', textValue: 'I want to join Glass Health because I built big data PySpark pipelines and Liquibase grant automation during my apprenticeship.', groundedSource: 'x', confidence: 0.99 }), false);
    const badKey = QaSemanticCache.buildKey({ question: 'Website', controlType: 'text', options: [], profileHash: 'abc' });
    cache.set(badKey, 'Website', [], { fieldKey: 'w', action: 'fill_text', textValue: 'None', groundedSource: 'x', confidence: 0.99 }, 'gemini');
    assert.equal(cache.get(badKey), null);
  } finally {
    cache.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
