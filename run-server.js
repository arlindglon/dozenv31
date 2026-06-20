// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require('child_process');
const child = spawn('npx', ['next', 'dev', '-p', '3000'], {
  cwd: '/home/z/my-project',
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true
});
child.unref();
console.log('Server PID:', child.pid);
// Keep this process alive briefly to let the server start
setTimeout(() => process.exit(0), 5000);
