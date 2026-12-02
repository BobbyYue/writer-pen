// Run through a real host's code/tool layer, never a model-written receipt.
// Supports Codex native tools, portable subagent tools, or an explicit options.adapter.
// No Node or network dependency. All model choices inherit the calling host.
const _quoteShell = value => "'" + String(value).replace(/'/g, "'\\''") + "'";

function createCodexAdapter(tools, options) {
  const required = ['exec_command', 'write_stdin', 'multi_agent_v1__spawn_agent', 'multi_agent_v1__wait_agent', 'multi_agent_v1__close_agent'];
  for (const name of required) {
    if (typeof tools[name] !== 'function') return null;
  }
  const python = options.python || 'python3';
  const script = options.skillRoot + '/scripts/writing_host.py';
  const collect = async result => {
    let output = result.output || '';
    while (result.session_id) {
      result = await tools.write_stdin({session_id: result.session_id, chars: '', yield_time_ms: 1000, max_output_tokens: 2000});
      output += result.output || '';
    }
    if (result.exit_code !== 0) throw new Error('Managed native bridge rejected the operation; inspect its private records');
    return JSON.parse(output);
  };
  return {
    name: 'codex-native',
    async command(args, input) {
      const parts = [python, '-B', script, ...args];
      let cmd = parts.map(_quoteShell).join(' ');
      let transportPath;
      try {
        const serialized = input === undefined ? undefined : JSON.stringify(input);
        const fileInput = serialized !== undefined && typeof tools.apply_patch === 'function';
        if (fileInput) {
          const reserve = 'import json,os,sys,tempfile; fd,p=tempfile.mkstemp(prefix=".writing-host-transport-",suffix=".json",dir=sys.argv[1]); os.close(fd); print(json.dumps({"path":p}))';
          const reserved = await collect(await tools.exec_command({cmd: _quoteShell(python) + ' -c ' + _quoteShell(reserve) + ' ' + _quoteShell(options.run), yield_time_ms: 1000, max_output_tokens: 2000}));
          transportPath = reserved.path;
          const patched = await tools.apply_patch('*** Begin Patch\n*** Update File: ' + transportPath + '\n@@\n+' + serialized + '\n*** End Patch');
          if (patched && patched.isError) throw new Error('Native bridge could not save its private transport input');
          const forward = 'import subprocess,sys\nwith open(sys.argv[1], "rb") as source:\n p=subprocess.run(sys.argv[2:],stdin=source,text=True,encoding="utf-8",capture_output=True)\nsys.stdout.write(p.stdout); sys.stderr.write(p.stderr); sys.exit(p.returncode)';
          cmd = _quoteShell(python) + ' -c ' + _quoteShell(forward) + ' ' + _quoteShell(transportPath) + ' ' + cmd;
        } else if (serialized !== undefined) {
          // Hosts without apply_patch retain only the bounded, small-input PTY path.
          if (serialized.length > 8192) throw new Error('Large native input requires apply_patch; preserve the live agent and resume this task with file transport');
          cmd = _quoteShell(python) + ' -c ' + _quoteShell('import subprocess,sys,termios; a=termios.tcgetattr(0); a[3]&=~(termios.ECHO|termios.ICANON); termios.tcsetattr(0,termios.TCSANOW,a); p=subprocess.run(sys.argv[1:],input=sys.stdin.readline(),text=True,capture_output=True); sys.stdout.write(p.stdout); sys.stderr.write(p.stderr); sys.exit(p.returncode)') + ' ' + cmd;
        }
        let result = await tools.exec_command({cmd, tty: serialized !== undefined && !fileInput, yield_time_ms: 1000, max_output_tokens: 2000});
        if (serialized !== undefined && !fileInput) {
          if (!result.session_id) throw new Error('Native bridge input channel failed');
          const prefix = result.output || '';
          result = await tools.write_stdin({session_id: result.session_id, chars: serialized + '\n', yield_time_ms: 1000, max_output_tokens: 2000});
          result = {...result, output: prefix + (result.output || '')};
        }
        return await collect(result);
      } catch (error) {
        error.transportPath = transportPath;
        throw error;
      }
    },
    async readPrompt(promptPath) {
      const promptResult = await tools.exec_command({
        cmd: _quoteShell(python) + ' -c ' + _quoteShell('import pathlib,sys,json; print(json.dumps({"text":pathlib.Path(sys.argv[1]).read_text()}))') + ' ' + _quoteShell(promptPath),
        max_output_tokens: 60000
      });
      if (promptResult.exit_code !== 0 || promptResult.original_token_count > 59000) {
        throw new Error('Prepared review input could not be read completely');
      }
      return JSON.parse(promptResult.output).text;
    },
    async spawn(spawnArguments) {
      return await tools.multi_agent_v1__spawn_agent(spawnArguments);
    },
    async wait(agentId, timeoutMs) {
      return await tools.multi_agent_v1__wait_agent({targets: [agentId], timeout_ms: timeoutMs});
    },
    async close(agentId) {
      return await tools.multi_agent_v1__close_agent({target: agentId});
    },
    formatRaw(spawnArguments, spawn, returned) {
      return {arguments: spawnArguments, spawn, wait: returned};
    }
  };
}

function createPortableAdapter(tools, options) {
  const execFn = tools && (tools.run_command || tools.exec || tools.exec_command);
  const spawnFn = tools && (tools.spawn_agent || tools.invoke_subagent);
  const waitFn = tools && tools.wait_agent;
  if (typeof execFn !== 'function' || typeof spawnFn !== 'function') return null;
  const python = options.python || 'python3';
  const script = options.skillRoot + '/scripts/writing_host.py';
  const writeFileFn = typeof tools.write_file === 'function' ? tools.write_file : null;
  const readFileFn = typeof tools.read_file === 'function' ? tools.read_file : null;
  const closeFn = typeof tools.close_agent === 'function' ? tools.close_agent : null;
  const hostName = options.hostName || 'portable-subagent';

  const runShell = async (cmd, stdinText) => {
    const res = await execFn({cmd, stdin: stdinText});
    const code = res.exit_code !== undefined ? res.exit_code : (res.returncode !== undefined ? res.returncode : 0);
    const out = res.output !== undefined ? res.output : (res.stdout || '');
    if (code !== 0) throw new Error('Managed portable bridge rejected the operation; inspect its private records');
    return out;
  };

  return {
    name: hostName,
    async command(args, input) {
      let transportPath;
      try {
        const fullArgs = [...args];
        let stdinText;
        if (input !== undefined) {
          const serialized = JSON.stringify(input);
          if (writeFileFn) {
            const reserve = 'import json,os,sys,tempfile; fd,p=tempfile.mkstemp(prefix=".writing-host-transport-",suffix=".json",dir=sys.argv[1]); os.close(fd); print(json.dumps({"path":p}))';
            const reserved = JSON.parse(await runShell(_quoteShell(python) + ' -c ' + _quoteShell(reserve) + ' ' + _quoteShell(options.run)));
            transportPath = reserved.path;
            await writeFileFn({path: transportPath, content: serialized});
            fullArgs.push('--input', transportPath);
          } else {
            stdinText = serialized;
          }
        }
        const cmd = [python, '-B', script, ...fullArgs].map(_quoteShell).join(' ');
        return JSON.parse(await runShell(cmd, stdinText));
      } catch (error) {
        error.transportPath = transportPath;
        throw error;
      }
    },
    async readPrompt(promptPath) {
      if (readFileFn) {
        const res = await readFileFn({path: promptPath});
        return typeof res === 'string' ? res : res.content;
      }
      const out = await runShell(_quoteShell(python) + ' -c ' + _quoteShell('import pathlib,sys,json; print(json.dumps({"text":pathlib.Path(sys.argv[1]).read_text()}))') + ' ' + _quoteShell(promptPath));
      return JSON.parse(out).text;
    },
    async spawn(spawnArguments, request) {
      const rawSpawn = await spawnFn({...spawnArguments, role: request.role});
      const agentId = rawSpawn && (rawSpawn.agent_id || rawSpawn.conversation_id || rawSpawn.conversationId);
      if (!agentId) throw new Error('Portable subagent spawn did not return an agent_id or conversation_id');
      return rawSpawn.agent_id ? rawSpawn : {...rawSpawn, agent_id: agentId};
    },
    async wait(agentId, timeoutMs, spawn) {
      if (typeof waitFn === 'function') {
        const waited = await waitFn({agent_id: agentId, targets: [agentId], timeout_ms: timeoutMs});
        if (waited && waited.status && waited.status[agentId]) return waited;
        if (waited && typeof waited.completed === 'string') {
          return {timed_out: Boolean(waited.timed_out), status: {[agentId]: {completed: waited.completed}}};
        }
        return waited;
      }
      if (spawn && typeof spawn.completed === 'string') {
        return {timed_out: false, status: {[agentId]: {completed: spawn.completed}}};
      }
      throw new Error('Portable host requires wait_agent or synchronous spawn completion');
    },
    async close(agentId) {
      if (closeFn) return await closeFn({agent_id: agentId, target: agentId});
      return {};
    },
    formatRaw(spawnArguments, spawn, returned) {
      const agentId = spawn.agent_id || spawn.conversation_id;
      const completed = returned && returned.status && returned.status[agentId] ? returned.status[agentId].completed : undefined;
      return {
        protocol: 'portable-subagent',
        host: hostName,
        arguments: spawnArguments,
        spawn,
        result: {completed},
        wait: returned
      };
    }
  };
}

function resolveHostAdapter(tools, options) {
  if (options && options.adapter && typeof options.adapter === 'object') {
    const required = ['command', 'readPrompt', 'spawn', 'wait'];
    for (const name of required) {
      if (typeof options.adapter[name] !== 'function') {
        throw new Error('Custom host adapter is missing required method: ' + name);
      }
    }
    return options.adapter;
  }
  const codex = tools && createCodexAdapter(tools, options);
  if (codex) return codex;
  const portable = tools && createPortableAdapter(tools, options);
  if (portable) return portable;
  const codexRequired = ['exec_command', 'write_stdin', 'multi_agent_v1__spawn_agent', 'multi_agent_v1__wait_agent', 'multi_agent_v1__close_agent'];
  const missing = codexRequired.find(name => !tools || typeof tools[name] !== 'function') || 'exec_command';
  throw new Error('Required native host capability is unavailable: ' + missing +
    ' (pass options.adapter, portable subagent tools, or use writing_host.py / writing_execution.py --backend CLI)');
}

async function runWritingHost(tools, options) {
  const adapter = resolveHostAdapter(tools, options);
  const args = ['prepare', options.run, '--packets', options.packets];
  if (options.nativeRun) args.push('--native-run', options.nativeRun);
  const active = new Map();
  let failure = null;

  const review = async request => {
    const promptText = await adapter.readPrompt(request.prompt, request);
    const spawnArguments = {fork_context: false, message: promptText};
    let spawn;
    if (request.status === 'started') {
      spawn = request.spawn;
    } else {
      if (request.status !== 'prepared') throw new Error('Uncertain prior launch; do not duplicate a possibly running reviewer');
      await adapter.command(['claim', options.run, '--request', request.attempt_id]);
      try {
        spawn = await adapter.spawn(spawnArguments, request);
      } catch (error) {
        await adapter.command(['launch-failed', options.run, '--request', request.attempt_id],
          {name: error.name || 'Error', message: String(error.message || error), code: error.code || null});
        throw new Error('Native launch failed without an agent receipt; inspect the saved error and confirm no agent exists before recover-launch');
      }
      try {
        await adapter.command(['started', options.run, '--request', request.attempt_id], spawn);
      } catch (error) {
        const agentId = spawn && (spawn.agent_id || spawn.conversation_id);
        error.recovery = {run: options.run, requestId: request.attempt_id, agentId, spawn, transportPath: error.transportPath};
        error.message += '; preserve agent ' + agentId + ' and error.recovery.spawn' +
          (error.transportPath ? '; keep transport file ' + error.transportPath : '') + '; do not relaunch';
        throw error;
      }
    }
    const agentId = spawn.agent_id || spawn.conversation_id;
    // No short polling: preserve the same live reviewer across timeout waits.
    let returned;
    let waits = 0;
    do {
      returned = await adapter.wait(agentId, 120000, spawn);
    } while (returned && returned.timed_out && ++waits < 3);
    if (returned && returned.timed_out) {
      throw new Error('Review is still running; resume the same stored agent instead of starting another');
    }
    const raw = typeof adapter.formatRaw === 'function'
      ? adapter.formatRaw(spawnArguments, spawn, returned)
      : {arguments: spawnArguments, spawn, wait: returned};
    let imported;
    try {
      imported = await adapter.command(['finish', options.run, '--request', request.attempt_id], raw);
    } catch (error) {
      error.recovery = {run: options.run, requestId: request.attempt_id, agentId, raw, transportPath: error.transportPath};
      error.message += '; agent ' + agentId + ' remains open; preserve error.recovery.raw' +
        (error.transportPath ? ' and transport file ' + error.transportPath : '') + '; recover the same request without relaunch';
      throw error;
    }
    if (typeof adapter.close === 'function') {
      await adapter.close(agentId);
    }
    return imported;
  };

  try {
    for (;;) {
      if (!failure) {
        const batch = await adapter.command(args);
        if (batch.complete) {
          const remaining = await Promise.all(active.values());
          const failed = remaining.find(value => value.error);
          if (failed) throw failed.error;
          return {status: 'captured', round: batch.round, results: batch.results};
        }
        for (const request of batch.requests) {
          if (active.has(request.attempt_id)) continue;
          const result = review(request).then(
            value => ({id: request.attempt_id, value}),
            error => ({id: request.attempt_id, error})
          );
          active.set(request.attempt_id, result);
        }
      }
      if (!active.size) throw failure || new Error('No runnable request; native dependency or transport is blocked');
      // Release dependents after each collected return, not after the slowest peer.
      const completed = await Promise.race(active.values());
      active.delete(completed.id);
      if (completed.error) failure = failure || completed.error;
    }
  } catch (error) {
    await Promise.all(active.values());
    throw error;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {runWritingHost, resolveHostAdapter, createCodexAdapter, createPortableAdapter};
}
