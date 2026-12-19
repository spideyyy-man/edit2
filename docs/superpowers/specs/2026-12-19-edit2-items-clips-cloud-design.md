# Item approvals, AI clipping and cloud rendering

Date: 2026-12-19. Requested by the user on 2026-12-18: "Approving B-roll, music cues and sound effects one item at a time
[...] then add a section for AI clipping which clips the video and helps in making reels with it, like an mp4 or yt url
[...] right now for test render in cloud, I have no problem in my videos going out, and in this website keep it as an option."

Trackers: `edit2-0mf` (M6 items), the clipping epic, and `edit2-5ux` (M8 cloud; this covers rendering only, not Claude workers).

## 1. Item approvals (M6)

Items stay where they already live, in their stage's outputs, so versions, restore and invalidation keep working. No second engine.

| Stage | Items | Swap with | Redo |
|---|---|---|---|
| `broll` (footage films) | `outputs.items[]` | an alternate, an uploaded clip, a stock pick | search again, with an optional query |
| `music` (footage films) | the one track | an alternate, an uploaded track, a stock track | a new score variation |
| `sound` (footage films) | `outputs.cues[]` | another effect kind, an uploaded effect | not needed: effects are deterministic |
| `sound` (crew films) | `outputs.cues[]`, one per effect in `audio/sound.json` | another effect kind, an uploaded effect | not needed; the stems are re-mixed without Claude |

- Each item has a stable `id`, a `decision` (`pending`, `approved`, `removed`) and `alternates` (asset ids, newest last, at most 5).
- **Approved items survive a re-run.** Requesting changes on the stage re-makes only the items not approved. Removed items stay removed.
- Approving the stage does not approve its pending items: otherwise re-running an approved stage would change nothing.
- Changing an item of an already approved stage resets only what uses it (`compose`, `qc`, `export`; for a crew film `qc`, `export`). Leaving out or putting back a cutaway also resets `sound`, because effects are cued on cutaways. Approving resets nothing.
- A change that cannot be mixed into a crew film is refused, and the film keeps the sound it had.
- A new music upload also resets the `music` stage, so it is picked up.
- Items cannot change while their stage or a dependent stage is running (409 with the stage's name).
- `sound` becomes an approval gate (`approval: true`) for new productions. Stored productions keep their stored gate.
- `compose` must use the music stage's chosen asset. Today it takes the first music asset in the project, so a swap would be ignored.

## 2. Clips

A new top-level section, `/clips`.

1. **Source:** an uploaded video, a YouTube link, or a direct https link to a video file. The person confirms they may use it.
2. **Import:** YouTube goes through `yt-dlp`, run as a separate program, restricted to its YouTube extractors, with no config file, no playlist, and caps on length and size. Direct links use the same per-hop private-address check as stock downloads. Without `yt-dlp` the link option says so; uploads still work.
3. **Find moments:** the source is transcribed, then Claude proposes clips from the timed transcript. Code checks each one: inside the source, 15 to 90 s, snapped to sentence edges, no overlaps. Without Claude a rule-based scorer proposes them, labelled as such.
4. **Choose:** each proposal shows its title, hook, reason, score and a preview of that span. The person approves, dismisses, or changes the start and end.
5. **Make the reel:** silences and fillers are cut, each shot is framed on the face found in it in 9:16, word-by-word captions and an optional hook title are added, and it renders with the `reels` delivery profile. The render job carries the clip's own timeline, so the project's timeline is never touched.
6. **Open in editor:** puts a clip on the timeline of the video's own project for hand editing. What was there stays in the timeline's history. A copy of the project would also copy the source video, which can be gigabytes.

Data: `clip_runs` (one per source) and `clips` (one per proposal), both removed with their project. Access goes through the project, as everywhere else.

## 3. Cloud rendering

- An export has `where: 'local' | 'cloud'`, default `local`. Choosing cloud on an export is the consent for that export's media. An AI production starts its own final render, so it has the same choice on its Final video panel (`renderIn` in the project's settings). QC previews always render here.
- The cloud is GitHub Actions in a **private** repository named by `CLOUD_RENDER_REPO`. The server checks visibility before every upload and refuses a public one. Empty: the option is shown as not set up.
- This computer works out the ffmpeg command; only the files it reads are sent, with the command, the caption file and the fonts. They are deleted from the repository after the result is downloaded, and on failure.
- The returned file passes the same checks as a local render before it is accepted. A cloud failure is reported and never silently replaced by a local render.

## 4. Testing

Logic tests run locally one file at a time. Full suites, renders and browser checks run on GitHub Actions. Claude, `yt-dlp` and the cloud are faked in tests; a live run of each is listed as not done until it is.

## 5. Order

Items, then clips, then cloud rendering. Each is committed on its own.
