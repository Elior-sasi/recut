// electron-builder afterPack: Widevine VMP signature for the packed app (castLabs EVS, free; the account is in the repository's
// secrets EVS_ACCOUNT_NAME / EVS_PASSWD - the workflow signs in before packaging). Without the signature FREE TV's licence server
// answers 400 (seen 6.12 with the development signature). No account in the environment = skipped with a warning (local builds).
const { execFileSync } = require('child_process');
exports.default = async function (ctx) {
  if (ctx.electronPlatformName !== 'win32') return;
  if (!process.env.EVS_ACCOUNT_NAME) { console.warn('vmp-sign: no EVS account in the environment - NOT signed (protected playback will not work)'); return; }
  const py = process.env.EVS_PYTHON || 'python';
  execFileSync(py, ['-m', 'castlabs_evs.vmp', '-n', 'sign-pkg', ctx.appOutDir], { stdio: 'inherit' });
  execFileSync(py, ['-m', 'castlabs_evs.vmp', '-n', 'verify-pkg', ctx.appOutDir], { stdio: 'inherit' });
};
