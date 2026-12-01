import net from 'node:net';

const result = await new Promise(resolve => {
  const socket = net.connect({ host: '127.0.0.1', port: 9 });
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

if (result !== 'EPERM' && result !== 'EACCES') {
  process.stderr.write('performance_os_network_denial_unverified:' + result + '\n');
  process.exit(1);
}

process.stdout.write('performance_os_network_denial_verified:' + result + '\n');
