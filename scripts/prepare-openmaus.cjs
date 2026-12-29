'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const sha = '1aa6f5fc2855e8fad4aafe66b96208a261b2a83d'
const archive = path.join(root, '.local', 'openmaus-1aa6.tar.gz')
const target = path.join(root, 'build', 'openmaus')
const stamp = '0.1.223-' + sha
const exists = p => fs.existsSync(path.join(target, p))
if (exists('stamp') && fs.readFileSync(path.join(target,'stamp'),'utf8') === stamp &&
    exists('ui/index.html') && exists('server/index.js') && exists('duckdb/node_modules/@cursor/sdk/package.json') &&
    !process.argv.includes('--rebuild')) process.exit(0)

fs.mkdirSync(path.dirname(archive), { recursive: true })
if (!fs.existsSync(archive)) {
  execFileSync('curl', ['-fsSL','--retry','2','https://codeload.github.com/milind-soni/OpenMausBot/tar.gz/' + sha, '-o',archive + '.part'], { stdio:'inherit' })
  fs.renameSync(archive + '.part',archive)
}
const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
if (digest !== '31ddc561e0ef3607a53e461b114d6884cd3f43c4067ebb793c293cc1d52c66c6') throw Error('OpenMausBot archive hash mismatch')
const cwd = fs.mkdtempSync(path.join(root,'.local','omb-build-'))
const run = (bin,args) => execFileSync(bin,args,{ cwd, stdio:'inherit' })
run('tar',['-xzf',archive,'--strip-components=1','--exclude=*/enterprise'])
if (fs.existsSync(path.join(cwd,'enterprise'))) throw Error('Unexpected enterprise source')
// pnpm 11 requires integrity for the SheetJS tarball pinned by upstream.
const lock = path.join(cwd,'pnpm-lock.yaml')
fs.writeFileSync(lock, fs.readFileSync(lock,'utf8').replace('resolution: {tarball: https://cdn.sheetjs.com',
  'resolution: {integrity: sha512-oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==, tarball: https://cdn.sheetjs.com'))
const install = ['--filter','.','install','--frozen-lockfile','--ignore-scripts','--config.manage-package-manager-versions=false']
if (process.platform === 'win32') run('cmd.exe',['/d','/c','pnpm.cmd',...install])
else run('pnpm',install)
run(process.execPath,['scripts/bundle-server.mjs'])
run(process.execPath,['scripts/prepare-duckdb.mjs'])
run(process.execPath,['--max-old-space-size=6500','node_modules/vite/bin/vite.js','build'])
fs.mkdirSync(path.dirname(target),{recursive:true})
const stage = fs.mkdtempSync(path.join(path.dirname(target),'openmaus-stage-'))
fs.cpSync(path.join(cwd,'dist-native','duckdb',process.platform + '-' + process.arch),path.join(stage,'duckdb'),{recursive:true})
for (const [from,to] of [['dist','ui'],['dist-server','server'],['skills','skills'],['LICENSE','LICENSE'],['NOTICE','NOTICE'],['LICENSING.md','LICENSING.md']]) {
  fs.cpSync(path.join(cwd,from),path.join(stage,to), { recursive:true })
}
for (const entry of ['ui/index.html','server/index.js']) fs.accessSync(path.join(stage,entry))
fs.writeFileSync(path.join(stage,'stamp'), stamp)
if (fs.existsSync(target)) fs.renameSync(target,path.join(cwd,'previous-build'))
fs.renameSync(stage,target)
console.log('Prepared OpenMausBot',stamp)
