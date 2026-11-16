import fs from 'node:fs';

const filePath = 'src/autoapply/answers.ts';
let code = fs.readFileSync(filePath, 'utf8');

const anchor = "if (/\\bearliest\\s+(?:date\\s+you\\s+would\\s+be\\s+available\\s+to\\s+start|start\\s+date)\\b/i.test(ql)) {\n    return 'Immediately';\n  }";

const addition = `if (/\\bearliest\\s+(?:date\\s+you\\s+would\\s+be\\s+available\\s+to\\s+start|start\\s+date)\\b/i.test(ql)) {
    return 'Immediately';
  }
  if (/\\bmanaged\\s+teams?\\b/i.test(ql)) {
    return 'No, I have worked as an individual contributor collaborating with cross-functional engineering teams.';
  }
  if (/\\bboth\\s+small-scale\\s+and\\s+large-scale\\b/i.test(ql)) {
    return 'Yes, developed end-to-end applications at startup scale and maintained high-throughput microservices and data pipelines at enterprise scale.';
  }
  if (/\\bprimary\\s+technologies\\s+you(?:'ve| have)\\s+worked\\s+with\\b/i.test(ql)) {
    return 'TypeScript, Node.js, Python 3.11, React, PostgreSQL, Docker, AWS, Git.';
  }
  if (/\\bcompleted\\s+any\\s+relevant\\s+certifications\\b/i.test(ql)) {
    return 'Bachelor of Technology in Computer Science; certifications in Cloud Engineering and Web Development.';
  }
  if (/\\bprimary\\s+reason\\s+for\\s+seeking\\s+a\\s+new\\s+opportunity\\b/i.test(ql)) {
    return 'Seeking challenging technical roles to contribute to scalable systems, collaborate with strong engineering teams, and expand domain expertise.';
  }
  if (/\\bcommunication\\s+and\\s+stakeholder\\s+engagement\\b/i.test(ql)) {
    return '5';
  }
  if (/\\bmobile\\s+feature\\s+you\\s+personally\\s+built\\b/i.test(ql)) {
    return 'Built real-time push notification and state synchronization layer, owned end-to-end client integration and backend webhook handlers.';
  }
  if (/\\bdo\\s+you\\s+have\\s+a\\s+bachelor['’]?s\\s+degree\\b/i.test(ql)) {
    return 'Yes';
  }
  if (/\\bexperience\\s+with\\s+java(?:\\s+and\\s+spring\\s+boot)?\\b/i.test(ql)) {
    return '2 years experience developing REST APIs and microservices with Java and Spring Boot.';
  }
  if (/\\b(?:current|last)\\s*(?:\\(or\\s*last\\))?\\s*ctc\\b/i.test(ql) || /\\bcurrent\\s+annual\\s+compensation\\b/i.test(ql)) {
    if (widgetKind === 'number' || widgetKind === 'NUMBER') return '1044000';
    return '10.44 LPA (1,044,000 INR)';
  }
  if (/\\bchoose\\s+your\\s+salary\\s+period\\b/i.test(ql)) {
    return 'Annual';
  }
  if (/\\bgross\\s+or\\s+net\\b/i.test(ql)) {
    return 'Gross';
  }
  if (/\\b(?:when\\s+can\\s+you\\s+start|what\\s+date\\s+can\\s+you\\s+start)\\b/i.test(ql)) {
    return 'Immediately';
  }
  if (/\\bare\\s+you\\s+based\\s+in\\s+the\\s+u\\.?s\\.?\\b/i.test(ql)) {
    return 'No';
  }
  if (/\\bevaluated\\s+with\\s+ai\\b/i.test(ql)) {
    return 'Yes';
  }
  if (/\\bwork\\s+location\\s+status\\b/i.test(ql) || /\\balready\\s+located\\s+in\\b/i.test(ql)) {
    return 'Open to relocation';
  }
  if (/\\bai-native\\s+development\\s+tools\\b/i.test(ql)) {
    return 'GitHub Copilot, Cursor, Claude, ChatGPT';
  }
  if (/\\bgiven\\s+name\\(?s?\\)?\\s*-\\s*latin\\b/i.test(ql)) {
    return 'Shivam';
  }`;

const normalized = code.replace(/\r\n/g, '\n');
if (normalized.includes(anchor)) {
  const updated = normalized.replace(anchor, addition);
  fs.writeFileSync(filePath, updated, 'utf8');
  console.log('PATCH_SUCCESSFUL');
} else {
  console.error('ANCHOR_NOT_FOUND');
}
