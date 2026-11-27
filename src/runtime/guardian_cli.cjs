'use strict';

const { checkAndProtect } = require('../core/guardian.cjs');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hub-home') out.hubHome = argv[++i];
    else if (a === '--install-dir') out.installDir = argv[++i];
    else if (a === '--once') out.once = true;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const res = checkAndProtect({
    hubHome: args.hubHome,
    installDir: args.installDir,
    noSpawnExitHelper: true
  });
  if (process.stdout.isTTY) {
    console.log(JSON.stringify(res, null, 2));
  }
}

main();
