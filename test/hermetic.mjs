// Preloaded by `npm test` / `npm run test:unit`. Keeps automated runs from
// touching a real claude.ai account or the user's real config directory.
process.env.RAPTOR_TEST = "1";
process.env.NODE_ENV ??= "test";
