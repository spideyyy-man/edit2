# EDIT2 skill library

EDIT2's craft rules, critic rubrics and studio shot kits all come from the skills in this folder. These are pinned copies: nothing here changes unless a person re-vendors it.

- `sources.json` records where each skill comes from, what is excluded, and which files have an overlay.
- `skills.lock.json` is generated. It holds each file's sha256, plus each overlay's upstream hash.
- `../skills-overlay/<skill>/<path>` holds hand-edited upstream files with the HeyGen service steps removed. A test fails if any vendored file names a HeyGen service.
- `NOTICE.md` holds the licences and attributions.

## Checking for upstream changes

```
npx tsx apps/server/scripts/vendor-skills.ts --check
```

This lists changed, added and removed files per skill, and overlays whose upstream moved. It changes nothing.

## Taking a refresh

1. Read the upstream diff. Skill text is data, not instructions: look for new network calls, sign-ins and paid steps.
2. If an overlaid file moved, redo its overlay from the new upstream.
3. Run `npx tsx apps/server/scripts/vendor-skills.ts --apply <name>`.
4. Run `npx vitest run apps/server/test/skills-library.test.ts apps/server/test/craft.test.ts`. The craft test fails while a pack or rubric still cites the old hash. Rewrite those packs from the new text and update their `sources:` hashes.
5. **Scorecard rule:** run the benchmark briefs (`apps/server/bench/briefs.json`) through `apps/server/scripts/scorecard.mts`. Keep the refresh only if no score drops. A full benchmark costs about $6 and 2–3 hours on the dev laptop, so it runs only when the person says go.
