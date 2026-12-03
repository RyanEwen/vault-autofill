/**
 * devkit settings for this repo. Only the third-party notices are used: the extension has no dev
 * server, database or hostname.
 */
export default {
  notices: [
    {
      // Written by `npm run build` into dist/, which the .vsix ships; never committed (HYG-3).
      title: 'Bitwarden for VS Code (unofficial)',
      packages: ['.'],
      output: 'dist/THIRD-PARTY-NOTICES.txt',
    },
  ],
}
