import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { sha } from './artifact-baseline.ts'

export const hallCommit = 'aa3caf94bc5b01df546c2b2039785b0e140feb26'
const hashes: Record<string, string> = {
  "deliverables/hall/README.md": "c9edd7d7eb23db4b2d713b129bb3fe1cf336f6ae5967a1fca76f0e767a4c587f",
  "deliverables/hall/desktop-01-start.png": "ee736519707e38fbc88fb77f99efdb91b4b53e43a148a740332c5a9cf31db11f",
  "deliverables/hall/desktop-02-depart.png": "85c6e2933cec7a4e04773bd36e6d3c35b975abc16e0e6bfb7ab210f4a4dc2720",
  "deliverables/hall/desktop-03-walk.png": "062505e488418ef92713a32800996c3b716ce509d8c527d4ab159534997ccb4d",
  "deliverables/hall/desktop-04-arrive.png": "92e12d7c4fbacd94b7dbacd831685ba1828e15c42f333e8894df31944a5a3979",
  "deliverables/hall/desktop-05-detail.png": "5f6c34006d62f6ec61575f756639fe87a8c12cc9887f7eff2267dda84d929074",
  "deliverables/hall/phone-01-start.png": "ac2a930a517da3c623ebc0fea3afb8e825719ed82e935e6402fb280577461fd2",
  "deliverables/hall/phone-02-depart.png": "64da337fbf8e1032fcc22c54e0eb53f8b228ac3ca84a12895fe06d83b4065e0c",
  "deliverables/hall/phone-03-walk.png": "dffe5c499efab9760f25bd4d5b7dee15ade6b529c8b3acd34421535b68ee2623",
  "deliverables/hall/phone-04-arrive.png": "df18cb19f1e77176a8a5b05f9f8fe94fca67fafc03c308a92139c04eee460712",
  "deliverables/hall/phone-05-detail.png": "721347b2a1b2d1803d0f84e36b5826ff5e04d8ccee6dee5f9208cac46c46ca94",
  "test/hall-motion.test.ts": "633981fbeab8669f062d72f07c5a0bc8be0a8f0e05af327a9702429914fee746",
  "web/hall-motion.ts": "0ca2093609c6260297af883fcb4a0932040da9db856459fabf818e4d7fe0387b"
}

export function verifyHall(files: Map<string, Buffer>) {
  assert.equal(files.size, Object.keys(hashes).length)
  for (const [path, digest] of Object.entries(hashes)) {
    const file = files.get(path)
    assert.ok(file, path)
    assert.equal(sha(file), digest, path)
  }
  return files
}

export function hallFiles() {
  return verifyHall(new Map(Object.keys(hashes).map(path => [path, execFileSync('git',
    ['show', hallCommit + ':' + path], { timeout: 5000, maxBuffer: 32 * 1024 * 1024 })])))
}
