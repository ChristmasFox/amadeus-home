import net from 'node:net';
import { spawnSync } from 'node:child_process';

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const rawPort = argument('--proxy-port');
const proxyPort = Number(rawPort);
function connect(host, port) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    const timeout = setTimeout(() => {
      socket.destroy();
      resolve('timeout');
    }, 2000);
    socket.once('connect', () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', error => {
      clearTimeout(timeout);
      resolve(typeof error?.code === 'string' ? error.code : 'network_error');
    });
  });
}

export async function verifyModelEgressPolicy(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('performance_model_egress_proxy_port_invalid');
  }
  const allowedResult = await connect('127.0.0.1', port);
  const deniedPort = port === 65535 ? port - 1 : port + 1;
  const deniedResult = await connect('127.0.0.1', deniedPort);
  const bindResult = await new Promise(resolve => {
    const server = net.createServer();
    server.once('error', error => resolve(typeof error?.code === 'string' ? error.code : 'bind_error'));
    server.listen(0, '127.0.0.1', () => {
      server.close(() => resolve('bound'));
    });
  });
  if (allowedResult !== 'connected') throw new Error('performance_model_egress_proxy_unreachable');
  if (deniedResult !== 'EPERM' && deniedResult !== 'EACCES') {
    throw new Error('performance_model_egress_other_port_not_denied');
  }
  if (bindResult !== 'EPERM' && bindResult !== 'EACCES') {
    throw new Error('performance_model_egress_bind_not_denied');
  }
  const childProbe = spawnSync(process.execPath, ['-e', `const net=require('node:net');const server=net.createServer();server.once('error',error=>process.exit(['EPERM','EACCES'].includes(error.code)?0:1));server.listen(0,'127.0.0.1',()=>{server.close();process.exit(2)});`], {
    encoding: 'utf8',
    timeout: 3000,
  });
  if (childProbe.status !== 0) throw new Error('performance_model_egress_child_policy_not_inherited');
  return { allowedResult, deniedResult, bindResult, childPolicy: 'inherited' };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  if (!rawPort || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    process.stderr.write('usage: node assert-model-egress-policy.mjs --proxy-port PORT\n');
    process.exit(2);
  }
  try {
    const result = await verifyModelEgressPolicy(proxyPort);
    process.stdout.write('performance_model_egress_policy_verified:proxy=connected,other_port=' + result.deniedResult
      + ',bind=' + result.bindResult + ',child=' + result.childPolicy + '\n');
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'performance_model_egress_policy_failed') + '\n');
    process.exit(1);
  }
}
