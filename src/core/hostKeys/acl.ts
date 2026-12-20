// The access control lists of macOS, for the trust store: the mode of a file
// or a folder does not show them, so a store in 600 can still be writable by
// other users through an entry of its list. Node.js has no API to read them:
// `/bin/ls -lde` lists them, one entry per line after the line of the file.
// Linux needs no such check: an access control list there sets the group bits
// of the mode to its mask, which the check of the mode already refuses.

import * as childProcess from 'child_process';
import * as os from 'os';

const LS = '/bin/ls';

// The rights that let a user change a file or a folder, or what a folder holds.
const MODIFY = new Set([
  'write',
  'append',
  'writeattr',
  'writeextattr',
  'writesecurity',
  'chown',
  'delete',
  'add_file',
  'add_subdirectory',
  'delete_child',
]);

export interface AclEntry {
  principal: string;
  allow: boolean;
  rights: string[];
}

const ENTRY = /^ *[0-9]+: (\S+) (?:inherited )?(allow|deny) ([a-z_,]+)$/;

// The entries of the output of `ls -lde`, after its first line. Throws on a
// line that is not an entry: the list is then not trusted.
export function parseAclEntries(output: string): AclEntry[] {
  const lines = output.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    throw new Error('no output');
  }
  return lines.slice(1).map(line => {
    const match = ENTRY.exec(line);
    if (!match) {
      throw new Error('unexpected line');
    }
    return { principal: match[1], allow: match[2] === 'allow', rights: match[3].split(',') };
  });
}

// The first entry that lets a user other than `username` or root change the
// file or the folder, inherited or not, or by the inheritance of what a folder
// creates: any group counts, since it can hold other users.
export function entryForOthers(entries: AclEntry[], username: string): AclEntry | undefined {
  return entries.find(
    entry =>
      entry.allow &&
      entry.rights.some(right => MODIFY.has(right)) &&
      entry.principal !== `user:${username}` &&
      entry.principal !== 'user:root'
  );
}

// Why other users can change `target` through its access control list, or
// null when they cannot. Not on macOS: always null. A list that cannot be read
// or understood is a refusal, never a pass.
export function aclRefusal(target: string): string | null {
  if (process.platform !== 'darwin') {
    return null;
  }
  let entries: AclEntry[];
  try {
    const output = childProcess.execFileSync(LS, ['-lde', '--', target], {
      encoding: 'utf8',
      env: { LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    entries = parseAclEntries(output);
  } catch (error) {
    return 'its access control list cannot be read';
  }
  const entry = entryForOthers(entries, os.userInfo().username);
  return entry ? `its access control list lets ${entry.principal} change it` : null;
}
