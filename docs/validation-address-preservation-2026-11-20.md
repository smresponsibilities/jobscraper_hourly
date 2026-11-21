# AP-13: Preserve postal facts during validation recovery

The new healer truncates six-digit Indian PINs to five digits when a portal
expects a US ZIP. This changes the candidate's address rather than correcting
formatting. A five-digit validation message does not authorize a new postal code.

Preserve unsupported postal values in Node, injected DOM coercion and DOM healing.
Only normalize an already-five-digit value. Keep country/field mismatch visible
for correction at its source. Verify Indian PINs remain unchanged and valid
five-digit ZIPs retain their value.
