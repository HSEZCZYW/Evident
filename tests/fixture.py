import sys, os, asyncio, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '.local', 'sshtest'))
import asyncssh
class Fixture(asyncssh.SSHServer):
    def password_auth_supported(self):
        return True
    def validate_password(self,u,p):
        return u=='tester' and p=='fixture'
async def echo(process):
    if process.command and process.command.endswith('evident_fixture_command'):
        process.stdout.write("ssh fixture output\n")
        process.exit(0)
        return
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
        if len(sys.argv) > 1:
            os.makedirs(os.path.join(folder, 'demo', 'results'))
            with open(os.path.join(folder, 'demo', 'results', 'runs.csv'), 'w', encoding='utf-8', newline='\n') as source:
                source.write('dataset,method,seed,ACC\nDemo,Full,1,0.8\n')
        key=asyncssh.generate_private_key('ssh-ed25519')
        async with asyncssh.listen('127.0.0.1',0,server_factory=Fixture,
            server_host_keys=[key],process_factory=echo,sftp_factory=lambda c:asyncssh.SFTPServer(c,chroot=folder)) as listener:
            if len(sys.argv) > 1:
                print(listener.get_port(), key.get_fingerprint(), flush=True)
            else:
                print(listener.get_port(), flush=True)
            await asyncio.sleep(80)
asyncio.run(main())

