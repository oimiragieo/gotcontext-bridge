import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pinnedPowerShellPath, scrubChildEnv, readEnvLast } from './child-env.mjs';
import { throwIfStopped } from './call-time.mjs';
import { failure } from './outcome.mjs';

const currentVariable = 'GOTCONTEXT_BRIDGE_STATE_DIR';

export const defaultStatePath = (homeDir = os.homedir()) => path.join(homeDir, '.local', 'share', 'gotcontext-bridge');

function lstat(directory) {
  try { return fs.lstatSync(directory, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function sameIdentity(a, b) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function inspectDirectory(directory) {
  const selected = lstat(directory);
  if (!selected) {
    const { ancestor, tail } = splitExistingAncestor(directory);
    return { directory: tail.length ? path.join(ancestor.directory, ...tail) : ancestor.directory };
  }
  const before = selected.isSymbolicLink() ? fs.statSync(directory, { bigint: true }) : selected;
  const real = fs.realpathSync.native(directory);
  const after = lstat(real);
  if (!before.isDirectory() || !after?.isDirectory() || after.isSymbolicLink() ||
      (before.ino !== 0n && !sameIdentity(before, after))) throw new Error('Invalid state directory');
  return { directory: real, identity: before };
}

function splitExistingAncestor(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    const stat = lstat(current);
    if (stat) {
      return { ancestor: inspectDirectory(current), tail: tail.reverse() };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return { ancestor: { directory: current }, tail: tail.reverse() };
    }
    tail.push(path.basename(current));
    current = parent;
  }
}

/** Resolve an explicit root (including any junction) before handing it to state readers and writers. */
export function resolveStateDirectory(directory) {
  try { return inspectDirectory(path.resolve(directory)).directory; }
  catch { throw failure('The shared state location is not a verifiable directory. Check the configured path, its link target, and your access to it.', 'state_unavailable'); }
}

export const ensureStateDirectory = directory => { fs.mkdirSync(path.resolve(directory), { recursive: true, mode: 0o700 }); };

export function defaultStateDir({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  return resolveStateDirectory(readEnvLast(env, currentVariable, platform) || defaultStatePath(homeDir));
}

const run = promisify(execFile);
// Use SIDs rather than localized account names. This is a conservative ACL
// warning, not an Effective Access check (deny ACEs and group expansion vary).
const ACL_PROBE = `
$ErrorActionPreference = 'Stop'
# Read only the DACL and owner. Do not load a provider module or translate account names.
try { $acl = [IO.Directory]::GetAccessControl($env:BRIDGE_ACL_TARGET, [Security.AccessControl.AccessControlSections]'Access, Owner') }
catch { exit 11 }
$sid = [System.Security.Principal.SecurityIdentifier]
$trusted = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
$rootExists = $env:BRIDGE_ACL_PARENT -eq '0'
$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $raw.DiscretionaryAcl -or ($rootExists -and $acl.GetOwner($sid).Value -notin $trusted)) { 'review'; exit }
foreach ($ace in $acl.GetAccessRules($true, $true, $sid)) {
  if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -in ($trusted + 'S-1-3-0')) { continue }
  $inherit = $ace.InheritanceFlags -ne 'None'
  $applies = ($ace.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0
  # List/read data, create/write/append, delete child/object, change ACL/ownership, generic rights.
  if (($inherit -or ($rootExists -and $applies)) -and ([int]$ace.FileSystemRights -band 0xF00D0047)) { 'review'; exit }
}
'clear'
`;

/** Check state-directory permissions for doctor only; never modify ACLs/modes or expose paths/SIDs in the result. */
export async function stateDirectoryPrivacyWarning(directory, { signal, timeoutMs = 8000 } = {}) {
  throwIfStopped(signal);
  if (process.platform !== 'win32') {
    try {
      const root = path.resolve(directory);
      if (!lstat(root)) return;
      const real = resolveStateDirectory(root);
      const stat = fs.lstatSync(real);
      if (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077))) {
        return 'The shared state directory ownership or permissions may grant other local accounts access to plaintext delivery records. Restrict it to your user (chmod 700) and stop all apps before changing or moving state.';
      }
    } catch {
      return 'The bridge could not verify the shared state directory’s permissions. Restrict it to your user (chmod 700) and stop all apps before changing or moving state.';
    }
    return;
  }
  const remedy = 'Use a private per-user state directory in all apps. Review Windows Properties > Security > Advanced (including inheritance and existing delivery files); stop all apps before moving state. The bridge does not change ACLs.';
  let detail = 'The state path could not be resolved.';
  try {
    const root = path.resolve(directory);
    let target = root;
    while (!lstat(target)) {
      const parent = path.dirname(target);
      if (parent === target) throw new Error('State parent not found');
      target = parent;
    }
    const real = resolveStateDirectory(target);
    detail = 'The Windows permissions probe did not complete.';
    const { stdout } = await run(pinnedPowerShellPath(process.env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ACL_PROBE], {
        env: { ...scrubChildEnv(process.env), BRIDGE_ACL_TARGET: real, BRIDGE_ACL_PARENT: target === root ? '0' : '1' },
        maxBuffer: 4096, timeout: timeoutMs, windowsHide: true, signal,
      });
    throwIfStopped(signal);
    if (stdout.trim() === 'clear') return;
    if (stdout.trim() === 'review') return `The Windows state directory or its inherited permissions may grant other accounts access to plaintext delivery records. ${remedy}`;
    detail = 'The Windows permissions probe returned an unrecognized result.';
  } catch (error) {
    throwIfStopped(signal);
    if (error.code === 11) detail = 'Windows could not read the directory security descriptor.';
    else if (error.killed) detail = 'The Windows permissions probe timed out.';
  }
  return `The bridge could not verify the Windows state directory's permissions. ${detail} ${remedy}`;
}
