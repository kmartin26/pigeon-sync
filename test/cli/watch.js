// Preloaded by test/cli/qualification.js in each process of the command line
// interface (NODE_OPTIONS=--require). It records, as JSON lines in the file
// named by PIGEON_WATCH_LOG:
//
// - every call of a function that opens a network connection, resolves a name
//   or starts a process; the call fails, except a connection to an address of
//   PIGEON_WATCH_ALLOW (`host:port`, separated by commas), which is recorded
//   and made, and, on macOS, `/bin/ls -lde -- <absolute path>` by
//   execFileSync without a shell (the check of the access control lists of
//   the trust store), which is recorded and run;
// - the loading of ssh2, seen by its first call of crypto.getCiphers;
// - every call of a function of `fs` that takes a path (open, read, stat,
//   real path, link, access), with the path, and the flags of an open;
// - every call of a function of `fs` that writes, creates, removes or changes
//   a file, with the path (kind `fs-write`);
// - every module loaded by `require` that is not built into Node.js.
//
// The functions are replaced, not the loading of their modules: the bundle
// loads `child_process` (through ssh-config) without calling it.

'use strict';

const fs = require('fs');
const Module = require('module');
const net = require('net');
const tls = require('tls');
const dns = require('dns');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const childProcess = require('child_process');
const crypto = require('crypto');

const LOG = process.env.PIGEON_WATCH_LOG;
const append = fs.appendFileSync;
// appendFileSync calls fs.writeFileSync, which is traced: the writes of the
// log itself are not recorded.
let recording = false;

function record(entry) {
  if (LOG && !recording) {
    recording = true;
    try {
      append(LOG, JSON.stringify(entry) + '\n');
    } finally {
      recording = false;
    }
  }
}

function block(object, name, label) {
  const original = object[name];
  if (typeof original !== 'function') {
    return;
  }
  const blocked = function blocked() {
    record({ kind: 'blocked', name: label });
    throw new Error(`${label} is blocked by the qualification`);
  };
  // Lets the qualification check that nothing was left out.
  blocked.blockedByQualification = true;
  object[name] = blocked;
}

// The functions of the DNS module and of its resolvers that resolve a name or
// an address, own or inherited: every one, not a list that could miss one.
const DNS_FUNCTION = /^(resolve|lookup|reverse)/;

function blockDns(object, label) {
  const done = new Set();
  for (let level = object; level && level !== Object.prototype && level !== Function.prototype; level = Object.getPrototypeOf(level)) {
    Object.getOwnPropertyNames(level).forEach(name => {
      if (!done.has(name) && DNS_FUNCTION.test(name) && typeof object[name] === 'function') {
        done.add(name);
        block(level, name, `${label}.${name}`);
      }
    });
  }
}

// The addresses of the test servers that pigeon trust may reach.
const ALLOW = new Set((process.env.PIGEON_WATCH_ALLOW || '').split(',').filter(Boolean));

// The host and the port of the arguments of net.connect, net.createConnection
// and Socket.connect: (options), (port, host) or (path).
function targetOf(args) {
  const [first, second] = args;
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    if (typeof first.path === 'string') {
      return null;
    }
    return { host: typeof first.host === 'string' ? first.host : 'localhost', port: Number(first.port) }; // DevSkim: ignore DS162092
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^[0-9]+$/.test(first))) {
    return { host: typeof second === 'string' ? second : 'localhost', port: Number(first) }; // DevSkim: ignore DS162092
  }
  return null;
}

// net.connect calls Socket.prototype.connect: only the outer call of a
// connection is recorded, so that each attempt counts once.
let connecting = 0;

function guardConnect(object, name, label) {
  const original = object[name];
  const guarded = function guarded(...args) {
    if (connecting > 0) {
      return original.apply(this, args);
    }
    const target = targetOf(args);
    const address = target ? `${target.host}:${target.port}` : null;
    if (address !== null && ALLOW.has(address)) {
      record({ kind: 'connect', name: label, address });
      connecting += 1;
      try {
        return original.apply(this, args);
      } finally {
        connecting -= 1;
      }
    }
    record({ kind: 'blocked', name: label, address });
    throw new Error(`${label} is blocked by the qualification`);
  };
  guarded.blockedByQualification = true;
  object[name] = guarded;
}

guardConnect(net, 'connect', 'net.connect');
guardConnect(net, 'createConnection', 'net.createConnection');
guardConnect(net.Socket.prototype, 'connect', 'net.Socket.connect');

// ssh2 lists the ciphers of Node.js when it loads (ssh2/lib/protocol/constants.js
// and keyParser.js); nothing else in the bundle does.
const getCiphers = crypto.getCiphers;
let ssh2Loaded = false;
crypto.getCiphers = function () {
  if (!ssh2Loaded) {
    ssh2Loaded = true;
    record({ kind: 'ssh2' });
  }
  return getCiphers.apply(this, arguments);
};
block(tls, 'connect', 'tls.connect');
blockDns(dns, 'dns');
blockDns(dns.promises, 'dns.promises');
blockDns(dns.Resolver.prototype, 'dns.Resolver');
blockDns(dns.promises.Resolver.prototype, 'dns.promises.Resolver');
['request', 'get'].forEach(name => {
  block(http, name, `http.${name}`);
  block(https, name, `https.${name}`);
});
block(dgram, 'createSocket', 'dgram.createSocket');
const execFileSync = childProcess.execFileSync;
['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].forEach(name => {
  block(childProcess, name, `child_process.${name}`);
});
// The only process allowed: the list of the access control list of a path, on
// macOS. The qualification checks which paths.
const listAcl = function listAcl(file, args, options) {
  if (
    process.platform === 'darwin' &&
    file === '/bin/ls' &&
    Array.isArray(args) &&
    args.length === 3 &&
    args[0] === '-lde' &&
    args[1] === '--' &&
    typeof args[2] === 'string' &&
    args[2].startsWith('/') &&
    !(options && options.shell)
  ) {
    record({ kind: 'process', file, args });
    return execFileSync.call(this, file, args, options);
  }
  record({ kind: 'blocked', name: 'child_process.execFileSync' });
  throw new Error('child_process.execFileSync is blocked by the qualification');
};
listAcl.blockedByQualification = true;
childProcess.execFileSync = listAcl;

// The functions of `fs` that take a path as their first argument.
const PATH_FUNCTIONS = [
  'open', 'openSync', 'readFile', 'readFileSync', 'createReadStream', 'opendir', 'opendirSync',
  'readdir', 'readdirSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'realpath', 'realpathSync',
  'readlink', 'readlinkSync', 'access', 'accessSync', 'exists', 'existsSync',
];
const PROMISE_FUNCTIONS = ['open', 'readFile', 'opendir', 'readdir', 'stat', 'lstat', 'realpath', 'readlink', 'access'];

function trace(object, name, label, kind = 'fs') {
  const original = object[name];
  if (typeof original !== 'function') {
    return;
  }
  const traced = function (target, ...rest) {
    const entry = { kind, name: label, path: typeof target === 'string' ? target : String(target) };
    if (/open$|openSync$/.test(label) && rest.length > 0 && (typeof rest[0] === 'string' || typeof rest[0] === 'number')) {
      entry.flags = rest[0];
    }
    record(entry);
    return original.call(this, target, ...rest);
  };
  Object.keys(original).forEach(key => {
    traced[key] = original[key];
  });
  object[name] = traced;
}

PATH_FUNCTIONS.forEach(name => {
  const original = fs[name];
  const nativeVariant = original && original.native;
  trace(fs, name, `fs.${name}`);
  if (nativeVariant) {
    trace(fs[name], 'native', `fs.${name}.native`);
  }
});
PROMISE_FUNCTIONS.forEach(name => trace(fs.promises, name, `fs.promises.${name}`));

// The functions of `fs` that write, create, remove or change a file, a folder
// or a link. A read-only command calls none of them.
const WRITE_FUNCTIONS = [
  'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rename', 'unlink', 'rm', 'rmdir', 'symlink', 'link',
  'chmod', 'lchmod', 'chown', 'lchown', 'utimes', 'lutimes', 'copyFile', 'cp', 'truncate', 'createWriteStream',
];
WRITE_FUNCTIONS.forEach(name => {
  trace(fs, name, `fs.${name}`, 'fs-write');
  trace(fs, `${name}Sync`, `fs.${name}Sync`, 'fs-write');
  trace(fs.promises, name, `fs.promises.${name}`, 'fs-write');
});

const load = Module._load;
Module._load = function (request, parent, isMain) {
  const name = request.startsWith('node:') ? request.slice(5) : request;
  if (!isMain && !Module.builtinModules.includes(name)) {
    record({ kind: 'require', name: request });
  }
  return load.call(this, request, parent, isMain);
};
