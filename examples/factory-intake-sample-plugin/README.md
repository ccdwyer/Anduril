# Factory Intake Sample Plugin (`C2-1` Outside-Core Verification)

This standalone example demonstrates building an external Milestone C2 intake plugin **outside** `apps/server/` depending exclusively on `@t3tools/factory-intake-sdk`, with zero imports from server internals or `@t3tools/contracts`.

## Contract Highlights

- **Plugin name:** `factory.intake.sample-pager` (`kind: "intake"`)
- **Required secrets:** `SAMPLE_PAGER_API_TOKEN`, `SAMPLE_PAGER_WEBHOOK_SECRET`
- **Webhook authentication:** `hmac_sha256_header` (`x-sample-pager-signature`, `sha256=<hex>`)
- **Vendor-sovereign keys:**
  - `incidentKey`: `alert.id`
  - `occurrenceKey`: `initial:<triggeredAtIso>` vs `reopen:<reopenedAtIso>`
  - `trigger`: `"first_seen" | "reopened"` (`"resolved"` notifications emit no work items)

## Local Verification

From the repository root:

```bash
pnpm exec effect-tsgo tsrs -p examples/factory-intake-sample-plugin/tsconfig.json --noEmit
vp test run --config examples/factory-intake-sample-plugin/vite.config.ts
```
