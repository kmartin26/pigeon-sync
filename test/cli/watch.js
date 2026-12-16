// Preloaded by test/cli/qualification.js in each process of the command line
// interface (NODE_OPTIONS=--require). It records, as JSON lines in the file
// named by PIGEON_WATCH_LOG:
//
// - every call of a function that opens a network connection, resolves a name
//   or starts a process; the call fails;
// - every call of a function of `fs` that takes a path (open, read, stat,
//   real path, link, access), with the path;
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

const LOG = process.env.PIGEON_WATCH_LOG;
const append = fs.appendFileSync;

function record(entry) {
  if (LOG) {
    append(LOG, JSON.stringify(entry) + '\n');
  }
}

function block(object, name, label) {
  const original = object[name];
  if (typeof original !== 'function') {
    return;
  }
  object[name] = function blocked() {
    record({ kind: 'blocked', name: label });
    throw new Error(`${label} is blocked by the qualification`);
  };
}

block(net, 'connect', 'net.connect');
block(net, 'createConnection', 'net.createConnection');
block(net.Socket.prototype, 'connect', 'net.Socket.connect');
block(tls, 'connect', 'tls.connect');
['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveSrv', 'resolveTxt', 'reverse'].forEach(name => {
  block(dns, name, `dns.${name}`);
  block(dns.promises, name, `dns.promises.${name}`);
});
['request', 'get'].forEach(name => {
  block(http, name, `http.${name}`);
  block(https, name, `https.${name}`);
});
block(dgram, 'createSocket', 'dgram.createSocket');
['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].forEach(name => {
  block(childProcess, name, `child_process.${name}`);
});

// The functions of `fs` that take a path as their first argument.
const PATH_FUNCTIONS = [
  'open', 'openSync', 'readFile', 'readFileSync', 'createReadStream', 'opendir', 'opendirSync',
  'readdir', 'readdirSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'realpath', 'realpathSync',
  'readlink', 'readlinkSync', 'access', 'accessSync', 'exists', 'existsSync',
];
const PROMISE_FUNCTIONS = ['open', 'readFile', 'opendir', 'readdir', 'stat', 'lstat', 'realpath', 'readlink', 'access'];

function trace(object, name, label) {
  const original = object[name];
  if (typeof original !== 'function') {
    return;
  }
  const traced = function (target, ...rest) {
    record({ kind: 'fs', name: label, path: typeof target === 'string' ? target : String(target) });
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

const load = Module._load;
Module._load = function (request, parent, isMain) {
  const name = request.startsWith('node:') ? request.slice(5) : request;
  if (!isMain && !Module.builtinModules.includes(name)) {
    record({ kind: 'require', name: request });
  }
  return load.call(this, request, parent, isMain);
};
