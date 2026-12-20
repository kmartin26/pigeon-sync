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

block(net, 'connect', 'net.connect');
block(net, 'createConnection', 'net.createConnection');
block(net.Socket.prototype, 'connect', 'net.Socket.connect');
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
