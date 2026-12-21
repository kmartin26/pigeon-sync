// The sftp.hostKeyVerification setting of the extension.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateKeyPair } = require('../helper/sshKeys');
const host = require('../../src/host');
const { default: logger } = require('../../src/logger');
const {
  createHostKeyPolicy,
  hostKeyVerificationMode,
  initHostKeyPolicy,
  resetHostKeyWarning,
} = require('../../src/modules/hostKeyPolicy');
const { createCorePorts } = require('../../src/modules/corePorts');
const { parseHostKeyText, trustStorePath, updateTrustStore, withKeyAdded } = require('../../src/core/hostKeys');

function setting(values) {
  jest.spyOn(host, 'getUserSetting').mockImplementation(section => {
    expect(section).toBe('sftp');
    return { inspect: name => (name === 'hostKeyVerification' ? values : undefined) };
  });
}

function memento(initial = {}) {
  const values = { ...initial };
  return { values, get: key => values[key], update: jest.fn(async (key, value) => { values[key] = value; }) };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  resetHostKeyWarning();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the mode', () => {
  test('off by default', () => {
    setting(undefined);
    expect(hostKeyVerificationMode()).toBe('off');
    setting({ defaultValue: 'off' });
    expect(hostKeyVerificationMode()).toBe('off');
  });

  test('strict only from the user setting: a workspace or a folder cannot change it', () => {
    setting({ defaultValue: 'off', globalValue: 'strict' });
    expect(hostKeyVerificationMode()).toBe('strict');
    setting({ defaultValue: 'off', workspaceValue: 'strict', workspaceFolderValue: 'strict' });
    expect(hostKeyVerificationMode()).toBe('off');
    setting({ defaultValue: 'off', globalValue: 'strict', workspaceValue: 'off', workspaceFolderValue: 'off' });
    expect(hostKeyVerificationMode()).toBe('strict');
    setting({ defaultValue: 'off', globalValue: 'STRICT' });
    expect(hostKeyVerificationMode()).toBe('off');
  });

  test('the ports of the extension carry the policy', () => {
    setting(undefined);
    expect(createCorePorts().hostKeys.verifier()).toBeUndefined();
  });
});

describe('strict', () => {
  let home;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigeon-policy-')));
    jest.spyOn(os, 'homedir').mockReturnValue(home);
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('verifies against the trust store of the user', () => {
    setting({ globalValue: 'strict' });
    const key = generateKeyPair('ed25519').public;
    const blob = Buffer.from(key.split(' ')[1], 'base64');
    const verifier = createHostKeyPolicy().verifier();
    expect(verifier.verify({ host: 'ssh.example.com', port: 22 }, blob)).toMatchObject({ trusted: false, code: 'HOST_KEY_UNKNOWN' });

    const file = trustStorePath(process.platform, process.env, home);
    expect(file.startsWith(home) || !!process.env.XDG_CONFIG_HOME).toBe(true);
    updateTrustStore(file, store => ({ store: withKeyAdded(store, 'ssh.example.com', parseHostKeyText(key)), result: null }));
    expect(verifier.verify({ host: 'ssh.example.com', port: 22 }, blob)).toEqual({ trusted: true });
  });
});

describe('the warning when the verification is off', () => {
  test('once per window, without waiting for the answer, and a log line at each connection', async () => {
    setting(undefined);
    let answer;
    const warning = jest.spyOn(host, 'showWarningMessage').mockImplementation(() => new Promise(resolve => (answer = resolve)));
    const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    initHostKeyPolicy(memento());
    const policy = createHostKeyPolicy();
    policy.unverified();
    policy.unverified();
    createHostKeyPolicy().unverified();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain('sftp.hostKeyVerification is "off"');
    expect(warning.mock.calls[0].slice(1)).toEqual(['Open Settings', "Don't Show Again"]);
    expect(info).toHaveBeenCalledTimes(3);
    answer(undefined);
    await flush();
  });

  test("Don't Show Again is remembered", async () => {
    const state = memento();
    jest.spyOn(host, 'showWarningMessage').mockResolvedValue("Don't Show Again");
    initHostKeyPolicy(state);
    createHostKeyPolicy().unverified();
    await flush();
    expect(state.update).toHaveBeenCalledWith('pigeon.hostKeyWarning.dismissed', true);

    resetHostKeyWarning();
    const warning = jest.spyOn(host, 'showWarningMessage');
    initHostKeyPolicy(state);
    createHostKeyPolicy().unverified();
    expect(warning).toHaveBeenCalledTimes(1);
  });

  test('a dismissed warning is not shown', () => {
    const warning = jest.spyOn(host, 'showWarningMessage');
    initHostKeyPolicy(memento({ 'pigeon.hostKeyWarning.dismissed': true }));
    createHostKeyPolicy().unverified();
    expect(warning).not.toHaveBeenCalled();
  });

  test('Open Settings opens the setting', async () => {
    jest.spyOn(host, 'showWarningMessage').mockResolvedValue('Open Settings');
    const command = jest.spyOn(host, 'executeCommand').mockResolvedValue(undefined);
    initHostKeyPolicy(memento());
    createHostKeyPolicy().unverified();
    await flush();
    expect(command).toHaveBeenCalledWith('workbench.action.openSettings', 'sftp.hostKeyVerification');
  });

  test('a failing warning never stops the connection', async () => {
    jest.spyOn(host, 'showWarningMessage').mockImplementation(() => {
      throw new Error('no window');
    });
    initHostKeyPolicy(memento());
    expect(() => createHostKeyPolicy().unverified()).not.toThrow();
    resetHostKeyWarning();
    jest.spyOn(host, 'showWarningMessage').mockRejectedValue(new Error('closed'));
    expect(() => createHostKeyPolicy().unverified()).not.toThrow();
    await flush();
  });
});
