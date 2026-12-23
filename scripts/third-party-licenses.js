// A webpack plugin that writes THIRD_PARTY_LICENSES beside the bundle: the
// license text of each package that the bundle holds. The list comes from the
// modules of the build, so that it follows the dependencies.
//
// A package that a dependency embeds in its own files is found by the marks of
// its build (`//#region …/node_modules/.pnpm/<package>@<version>/…`). The text
// of a package without a license file, or embedded, is in scripts/licenses,
// named by its exact version: another version fails the build until its text
// is added.
'use strict';

const fs = require('fs');
const path = require('path');

const TEXTS = path.join(__dirname, 'licenses');
const NAME = 'ThirdPartyLicenses';
const LICENSE_FILE = /^licen[cs]e([-.].*)?$/i;
const EMBEDDED = /\/\/#region [^\n]*?node_modules\/(?:\.pnpm\/([^/\n]+)\/node_modules\/)?((?:@[^/\n]+\/)?[^/\n]+)\//g;

// The folder of the package that a module comes from, or null.
function packageFolder(resource) {
  const file = resource.split('?')[0].split(path.sep).join('/');
  const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file);
  return match && match[1];
}

function storedText(id) {
  const file = path.join(TEXTS, `${id.replace('/', '+')}.txt`);
  if (!fs.existsSync(file)) {
    throw new Error(`No license text for ${id}, which the bundle holds: add ${path.relative(process.cwd(), file)}`);
  }
  return fs.readFileSync(file, 'utf8');
}

// `ajv-formats@3.0.1_ajv@8.18.0` is the version 3.0.1 of ajv-formats.
function embeddedId(name, folder) {
  const version = folder && folder.slice(name.length + 1).split('_')[0].split('(')[0];
  if (!version) {
    throw new Error(`The version of ${name}, embedded in a dependency, is not known`);
  }
  return `${name}@${version}`;
}

// The packages of a build: `name@version`, and the text of the license.
function licensesOf(modules) {
  const texts = new Map();
  const folders = new Set();
  for (const module of modules) {
    const folder = module.resource ? packageFolder(module.resource) : null;
    if (!folder) {
      continue;
    }
    folders.add(folder);
    const source = module.originalSource();
    const code = source ? String(source.source()) : '';
    for (const [, pnpm, name] of code.matchAll(EMBEDDED)) {
      const id = embeddedId(name, pnpm);
      texts.set(id, storedText(id));
    }
  }
  folders.forEach(folder => {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    const id = `${name}@${version}`;
    const files = fs.readdirSync(folder).filter(file => LICENSE_FILE.test(file)).sort();
    texts.set(
      id,
      files.length > 0 ? files.map(file => fs.readFileSync(path.join(folder, file), 'utf8')).join('\n') : storedText(id)
    );
    const notice = path.join(folder, 'NOTICE');
    if (fs.existsSync(notice)) {
      texts.set(id, `${texts.get(id)}\n${fs.readFileSync(notice, 'utf8')}`);
    }
  });
  return texts;
}

function documentOf(texts) {
  const parts = Array.from(texts.keys())
    .sort()
    .map(id => `${'='.repeat(80)}\n${id}\n${'='.repeat(80)}\n\n${texts.get(id).replace(/\r\n/g, '\n').trim()}\n`);
  return `dist/cli.js holds the following packages, under their own licenses.\n\n${parts.join('\n')}`;
}

class ThirdPartyLicenses {
  apply(compiler) {
    const { sources, Compilation } = compiler.webpack;
    compiler.hooks.thisCompilation.tap(NAME, compilation => {
      let texts = new Map();
      compilation.hooks.finishModules.tap(NAME, modules => {
        texts = licensesOf(modules);
      });
      compilation.hooks.processAssets.tap({ name: NAME, stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
        compilation.emitAsset('THIRD_PARTY_LICENSES', new sources.RawSource(documentOf(texts)));
      });
    });
  }
}

module.exports = ThirdPartyLicenses;
