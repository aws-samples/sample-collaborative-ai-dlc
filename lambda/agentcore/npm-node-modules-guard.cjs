'use strict';
// Loaded with `node --require` by the engine's npm and npx shims
// (workspace.js writeNpmShims), never by the runtime itself.
//
// The engine keeps node_modules off the session mount with a symlink per
// install root (workspace.js redirectHeavyDirs). npm refuses a symlinked
// node_modules: before it writes a package, @npmcli/arborist lstat()s the
// directory and, when it is not a real directory, deletes the link and installs
// onto the mount ("Removing non-directory"). That has been npm's behaviour
// since at least npm 9. A single install of a large project then chokes the
// session mount.
//
// Inside npm only, this module makes an engine-owned link (one that points
// below the off-mount root) read as the directory it points at, so npm installs
// through it. A relative symlink npm writes below such a link (workspace and
// `file:` packages, `../packages/app`) would resolve against the link's target
// on local disk, so it is written as the absolute path npm meant instead.
// Links the engine doesn't own, and every process other than npm, are left
// alone.

const path = require('node:path');

const isUnder = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const installGuard = ({ fs, root }) => {
  const base = path.resolve(root);
  // An engine-owned node_modules link: named node_modules, and a symlink whose
  // target is below the off-mount root.
  const owned = (p) => {
    if (typeof p !== 'string' && !(p instanceof URL)) return false;
    const file = p instanceof URL ? p.pathname : p;
    if (path.basename(file) !== 'node_modules') return false;
    try {
      return isUnder(base, path.resolve(path.dirname(file), fs.readlinkSync(file)));
    } catch {
      return false;
    }
  };
  // The nearest engine-owned node_modules link at or above dir.
  const ownedAncestor = (dir) => {
    for (let d = path.resolve(dir); ; d = path.dirname(d)) {
      if (owned(d)) return d;
      if (path.dirname(d) === d) return null;
    }
  };
  const target = (link, wanted) => {
    if (typeof wanted !== 'string' || path.isAbsolute(wanted)) return wanted;
    const modules = ownedAncestor(path.dirname(String(link)));
    if (!modules) return wanted;
    const logical = path.resolve(path.dirname(String(link)), wanted);
    // A link within the same node_modules (a .bin shim) resolves the same way
    // on local disk; one that leaves it would not.
    return isUnder(modules, logical) ? wanted : logical;
  };

  const fsp = fs.promises;
  const { lstat } = fsp;
  fsp.lstat = function (p, ...rest) {
    return owned(p) ? fsp.stat(p, ...rest) : lstat.call(this, p, ...rest);
  };
  const { lstatSync } = fs;
  fs.lstatSync = function (p, ...rest) {
    return owned(p) ? fs.statSync(p, ...rest) : lstatSync.call(this, p, ...rest);
  };
  const { symlink } = fsp;
  fsp.symlink = function (wanted, link, ...rest) {
    return symlink.call(this, target(link, wanted), link, ...rest);
  };
  const { symlinkSync } = fs;
  fs.symlinkSync = function (wanted, link, ...rest) {
    return symlinkSync.call(this, target(link, wanted), link, ...rest);
  };
};

const root = process.env.AIDLC_NODE_MODULES_ROOT;
if (root) installGuard({ fs: require('node:fs'), root });

module.exports = { installGuard };
