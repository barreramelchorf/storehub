// The ONE Chrome the suite runs on: Chrome for Testing, the build that puppeteer-core 26.3.0 is tested with
// (puppeteer-core/lib/puppeteer/revisions.js). Change it together with the puppeteer-core version in package.json.
// The system Chrome is never used by default, so a browser auto-update cannot change a result.
export const CHROME_BUILD_ID = '160.0.8195.19'
