# Long Recap surgical voice update
- [x] Add default 60-second output parts and isolated Studio subtitle/logo controls.
- [x] Test minute boundaries and Studio rendering in the browser; preserve other tools and upload/credit logic. 19 tests pass; signed-in fixture flow produces 60.01s + 5.01s H.264/AAC MP4s with visible Burmese subtitles and logo, no runtime errors or mobile overflow. Real Gemini/TTS and full-movie performance are not established by this fixture check.
- [x] Add isolated male/female selections, four speaker profiles and voice preview.
- [x] Preserve selected voice tone and speaker timestamps; 10 parsing/routing/timing tests pass.
- [x] Verify real TTS and 12-second H.264/AAC output on signed-in browser with fixture premium profile, script and upload; mobile has no horizontal overflow.
- [ ] Verify automatic Gemini speaker classification and lip timing on a full real movie — requires a real movie generation run; fixture test does not establish this.
