import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// Darwin sys/attr.h: request ATTR_CMN_RETURNED_ATTRS + ATTR_CMNEXT_CLONEID.
// Unlike file size, the kernel clone ID distinguishes a clone from a fresh checkout.
export function cloneIds(paths: string[]) {
  const ids = execFileSync('/usr/bin/python3', ['-I', '-S', '-c', `
import ctypes, os, struct, sys
lib = ctypes.CDLL(None, use_errno=True)
attrs = struct.pack('HHIIIII', 5, 0, 0x80000000, 0, 0, 0, 0x100)
for path in sys.argv[1:]:
    buf = ctypes.create_string_buffer(32)
    if lib.getattrlist(os.fsencode(path), attrs, buf, len(buf), 0x20):
        raise OSError(ctypes.get_errno(), path)
    mask, clone = struct.unpack_from('=IQ', buf.raw, 20)
    assert mask & 0x100 and clone
    print(clone)
`, ...paths], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n')
  assert.equal(ids.length, paths.length)
  return ids
}
