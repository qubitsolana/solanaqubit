import json,os,pathlib,socket,subprocess,time,urllib.request
root=pathlib.Path(__file__).resolve().parent.parent
os.chdir(root)
s=socket.socket();busy=s.connect_ex(('127.0.0.1',18991))==0;s.close()
if busy:raise SystemExit('The isolated validator port is already occupied')
env=dict(os.environ)
for k in ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']:env.pop(k,None)
private=root/'.private'
private.mkdir(parents=True,exist_ok=True)
config=private/'supervised-validator-cli.json'
config.write_text(json.dumps({'json_rpc_url':'http://127.0.0.1:18991','websocket_url':'ws://127.0.0.1:18992','keypair_path':os.devnull,'commitment':'confirmed'}))
mint=subprocess.check_output(['node','--input-type=module','-e','import {Keypair} from "@solana/web3.js"; console.log(Keypair.generate().publicKey.toBase58())'],text=True,env=env).strip()
log=(private/'supervised-validator.log').open('wb')
args=[os.environ.get('SOLANA_TEST_VALIDATOR','solana-test-validator'),'--config',str(config),'--mint',mint,'--reset','--ledger',str(root/'.private/supervised-ledger'),'--rpc-port','18991','--faucet-port','18993','--gossip-port','18994','--dynamic-port-range','19000-19050','--bind-address','127.0.0.1','--bpf-program','B6cPFKXvUfofqHcjGQo3mfpw54RYwpyr2EdQUudKL8Ut',str(root/'target/deploy/zer0_vault.so'),'--bpf-program',os.environ.get('ZER0_QUANTUM_BUILD_PROGRAM_ID','8fzJXZMn48p1G2ne5c9YRgxaCcoTa4ZPmPCVpByReC4o'),os.environ.get('ZER0_QUANTUM_TEST_ELF',str(root/'target/deploy/zer0_quantum_vault.so')),'--log']
p=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=log,stderr=log,env=env,start_new_session=True)
try:
 ready=False
 for _ in range(100):
  if p.poll() is not None:raise RuntimeError('Validator exited '+str(p.returncode))
  try:
   req=urllib.request.Request('http://127.0.0.1:18991',data=b'{"jsonrpc":"2.0","id":1,"method":"getSlot"}',headers={'Content-Type':'application/json'})
   with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=2) as response:slot=json.load(response)['result']
   if slot>=32:ready=True;break
  except Exception:pass
  time.sleep(.4)
 if not ready:raise RuntimeError('Validator did not become ready')
 print('Validator ready; starting RPC integration check.',flush=True)
 result=subprocess.run(['npm','run','test:rpc'],timeout=420,env=env)
 raise SystemExit(result.returncode)
finally:
 p.terminate()
 try:p.wait(timeout=10)
 except subprocess.TimeoutExpired:p.kill();p.wait()
 log.close()
