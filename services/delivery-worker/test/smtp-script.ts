import net from 'node:net';

/**
 * A scripted SMTP server for tests: it answers each command as told, and can drop the connection at a chosen point,
 * so every stage of a session (and every way it can end) can be produced on demand.
 */
export interface Script {
  /** Reply to RCPT TO, per address (default 250). */
  rcpt?: (address: string) => string;
  /** Reply to MAIL FROM (default 250). */
  mail?: string;
  /** Reply to the DATA command (default 354), or drop the connection instead. */
  data?: string | 'drop';
  /** After the whole body: the final reply (default 250), or drop the connection without one. */
  afterBody?: string | 'drop';
  /** Drop the connection once this many bytes of the body have arrived, before the end. */
  dropMidBody?: number;
  /** Advertise PIPELINING (default true). */
  pipelining?: boolean;
}

export interface ScriptedServer {
  port: number;
  /** Bodies received in full, and the envelope of each. */
  received: { from: string; to: string[]; body: string }[];
  /** Commands as the client sent them (no body). */
  commands: string[];
  close(): Promise<void>;
}

export async function scriptedServer(script: Script): Promise<ScriptedServer> {
  const received: ScriptedServer['received'] = [];
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    let inBody = false;
    let body = '';
    let from = '';
    let to: string[] = [];
    const reply = (line: string) => socket.write(`${line}\r\n`);
    reply('220 test.local ESMTP');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      while (true) {
        if (inBody) {
          // An empty body is just the terminator (nodemailer ends a pipelined DATA so when every RCPT was refused).
          if (body === '' && buffer.startsWith('.\r\n')) {
            buffer = buffer.slice(3);
            inBody = false;
            reply(to.length === 0 ? '554 5.5.1 No valid recipients' : '250 2.0.0 Ok: queued as TESTQ0');
            continue;
          }
          const end = buffer.indexOf('\r\n.\r\n');
          if (script.dropMidBody !== undefined && body.length + (end < 0 ? buffer.length : end) >= script.dropMidBody) {
            socket.destroy();
            return;
          }
          if (end < 0) {
            body += buffer;
            buffer = '';
            return;
          }
          body += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inBody = false;
          if (script.afterBody === 'drop') {
            socket.destroy();
            return;
          }
          received.push({ from, to, body });
          reply(script.afterBody ?? '250 2.0.0 Ok: queued as TESTQ1');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        commands.push(line);
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO')) reply(`250-test.local\r\n${script.pipelining === false ? '' : '250-PIPELINING\r\n'}250-8BITMIME\r\n250-SMTPUTF8\r\n250 DSN`);
        else if (cmd.startsWith('HELO')) reply('250 test.local');
        else if (cmd.startsWith('MAIL FROM')) {
          from = /<([^>]*)>/.exec(line)?.[1] ?? '';
          to = [];
          reply(script.mail ?? '250 2.1.0 Ok');
        } else if (cmd.startsWith('RCPT TO')) {
          const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
          const r = script.rcpt?.(address) ?? '250 2.1.5 Ok';
          if (r.startsWith('2')) to.push(address);
          reply(r);
        } else if (cmd === 'DATA') {
          if (script.data === 'drop') {
            socket.destroy();
            return;
          }
          const r = script.data ?? '354 End data with <CR><LF>.<CR><LF>';
          reply(r);
          if (r.startsWith('354')) {
            inBody = true;
            body = '';
          }
        } else if (cmd === 'RSET') reply('250 2.0.0 Ok');
        else if (cmd === 'QUIT') {
          reply('221 2.0.0 Bye');
          socket.end();
        } else reply('502 5.5.2 Error: command not recognized');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    commands,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
