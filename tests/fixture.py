import sys, os, asyncio, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '.local', 'sshtest'))
import asyncssh
class Fixture(asyncssh.SSHServer):
    def password_auth_supported(self):
        return True
    def validate_password(self,u,p):
        return u=='tester' and p=='fixture'
async def echo(process):
    process.stdout.write("ready\n")
    while True:
        try:
            line=await process.stdin.readline()
            if not line: break
            process.stdout.write("echo:"+line)
        except asyncssh.TerminalSizeChanged:
            continue
async def main():
    with tempfile.TemporaryDirectory() as folder:
        key=asyncssh.generate_private_key('ssh-ed25519')
        async with asyncssh.listen('127.0.0.1',0,server_factory=Fixture,
            server_host_keys=[key],process_factory=echo,sftp_factory=lambda c:asyncssh.SFTPServer(c,chroot=folder)) as listener:
            print(listener.get_port(),flush=True)
            await asyncio.sleep(80)
asyncio.run(main())

