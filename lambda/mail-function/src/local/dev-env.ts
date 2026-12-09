/**
 * Imported first by the dev server, before anything that creates the logger: Powertools reads its
 * settings when the logger is constructed. `POWERTOOLS_DEV` prints indented, readable JSON.
 */
process.env.POWERTOOLS_DEV ??= "true";
