#!/usr/bin/env node
// axioth: 질문 보드(cq)와 Workspace 연결(connect, login, link, push …)을 한 명령으로 쓴다. 명령 표는 src/cli.mjs에 있다.
import { run } from '../src/cli.mjs';

process.exitCode = await run(process.argv.slice(2));
