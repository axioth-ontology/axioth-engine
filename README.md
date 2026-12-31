# axioth

English | [한국어](README.ko.md)

`axioth` is a command-line program for people who build an ontology and want to know whether it works. It reads your competency questions, queries and ontology files and shows which questions can be answered and which concepts are still missing. It can also read your PostgreSQL database (read-only), run W3C R2RML mappings on it, keep the result as a graph on your own computer, and answer SPARQL queries over that graph with inferred facts. Source rows, samples, RDF data and snapshots stay local regardless of size. Workspace sync accepts supported model and competency question definitions only. Keep data and reports outside the folder you push.

**New here? Follow the [15-minute tutorial](docs/tutorial.md)** (Korean): it starts a sample PostgreSQL, asks it a question, and shows why the answer is right. No account needed.

## Install

You need Node.js 22 or later. On Linux and macOS:

```sh
curl -fsSL https://workspace.axioth.com/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://workspace.axioth.com/install.ps1 | iex
```

Open a new terminal and check it with `axioth --version`. To update, run the same command again.

### Install with npm

Use Node.js 22+ and npm. The package is not published to the registry yet. From the directory containing the supplied package, run the following. Installation starts no services.

```sh
npm install -g --offline --ignore-scripts ./axioth-engine-0.1.0.tgz
axioth --version
```

Alternatively, build from public GitHub with Git and pnpm 10.33.0.

```sh
git clone https://github.com/axioth-ontology/axioth-engine.git
cd axioth-engine
pnpm install --frozen-lockfile
pnpm run pack:cli
npm install -g --offline --ignore-scripts ./dist/cli/axioth-engine-0.1.0.tgz
```

Repeat the install with the new file to update. For source builds run `git pull --ff-only` first and repeat from pnpm install. Remove the CLI with `npm uninstall -g axioth-engine`. Check the executable path and version if another installer also provides `axioth`.

For a new Workspace DB connection, use Docker Desktop (Linux containers) or Docker Engine with the Compose plugin. Replace the example origin with your exact Workspace origin.

```sh
axioth init
axioth init --origin https://workspace.example.org --start
```

The first command only checks prerequisites. The second creates a new `axioth-db` directory with the [Workspace Compose kit](docker/README.md) and starts it. Omit `--start` to prepare files only. If the port is busy, choose another with `--port 17895`. Keep the original project and directory for existing installations. npm updates and removal leave Docker untouched. Stop it with `docker compose down` in that directory, without `-v` to retain volumes.

## Try it

The repository has a small library example: eight questions, six queries, an ontology and a few rows of data. Clone the repository (`git clone https://github.com/axioth-ontology/axioth-engine.git`) and, in the `axioth-engine` folder, run:

```sh
cd packages/axioth/test/fixtures/library
axioth cq --lang en --questions questions.en.json --queries queries --ontology library.ttl --shapes shapes.ttl --data sample-data.ttl --out /tmp/board.html
```

It prints this, and more:

```
8 questions: Answerable 4 · In progress 3 · Out of scope 1

Concepts to build
  Reservation, reservedBy  3 questions  Q4 Q5 Q6
                           → Answerable once built up to here: Q4 Q5
```

Four questions already have what they need. Building `Reservation` and `reservedBy` would make two more answerable. Open `/tmp/board.html` in a browser for the same result as a board. No database and no network are used.

To go from a PostgreSQL database to answers, follow the [tutorial](docs/tutorial.md) (Korean). Its last step replaces the sample with your own database.

## Large data

By default the graph lives in memory and is read again for every `axioth query`. That is fine up to about a million facts. Beyond that, `axioth load` prints one line telling you what to run:

```sh
axioth store install
axioth store use native
```

The first downloads the official Oxigraph program for your computer and checks its SHA-256. The second makes new loads in this project use it.

Answers are the same with either store. Nothing is downloaded or switched unless you run these, and the on-disk store opens no network port. Measurements up to 10 million facts are in the [program's guide](packages/axioth/README.md#디스크-저장소-큰-자료). There is also an experimental [Dockerfile](docker/Dockerfile) for Linux.

## Commands

| Command | What it does |
| --- | --- |
| `axioth cq` | Question board: which competency questions can be answered, what is missing |
| `axioth cq run` | Runs the questions on the current local graph and judges the answers |
| `axioth db` | Reads tables, columns, keys, comments and sample rows from your PostgreSQL, read-only |
| `axioth r2rml` | Runs an R2RML mapping on that database and writes N-Quads |
| `axioth load`, `loads` | Runs the mappings into a new local graph; lists, switches and rolls back |
| `axioth refresh` | [One local refresh for an OS scheduler](docs/scheduled-refresh.md) |
| `axioth query` | Read-only SPARQL on the local graph |
| `axioth store` | Installs an optional on-disk graph store for large data (the official Oxigraph build, checksum verified) |
| `axioth infer`, `explain` | Re-runs inference; says whether a fact was stated or inferred, and from what |
| `axioth serve` | Local API for paired browsers. [Metric](docs/metrics.md) changes require separate permission |
| `axioth llm`, `serve --llm` | Lets a paired page run a prompt on your own AI. Off by default. A page may ask to be remembered for 30 days; `axioth llm browsers` lists and ends these |
| `axioth mcp` | MCP server for your agent. Row values are withheld unless you turn them on |
| `axioth publish --dry-run --class Book` | Writes a local snapshot without contacting Workspace |
| `axioth connect`, `login`, `link`, `push`, `status`, `open`, `review`, `files`, `version` | Keeps a repository's model files in step with a Workspace project |

`axioth --help` lists everything; `axioth <command> --help` has the options. Some help texts and messages are in Korean.

## What is in here

| Path | Contents |
| --- | --- |
| [`packages/axioth`](packages/axioth/README.md) | The program |
| [`packages/core`](packages/core/README.md) | `@axioth/core`: the calculations, as pure functions that run in a browser and in Node |
| [`docs/cli-distribution.md`](docs/cli-distribution.md) | How the installable file is built, and what an installer has to do with it |
| [`docs/adr`](docs/adr/README.md) | Design decisions and their reasons (Korean) |

[Axioth Hub](https://www.axioth.com) ([source](https://github.com/KIMROTTI/axioth-ontology-hub)) is the public ontology catalogue and uses `@axioth/core` in its pages; [Axioth Workspace](https://workspace.axioth.com) is the web app for working on a model with others, and hands out this program.

## Develop

Edit `.mts` and `.ts` files. Installation and test scripts build them with strict TypeScript. Run `pnpm run build` after edits before invoking Node directly. The six generated `.mjs` files tracked under `packages/core/src` support Workspace pinning by Git commit. Commit their rebuilt output with the source.

```sh
pnpm install
pnpm test
pnpm run typecheck && pnpm run lint && pnpm run licenses && pnpm run test:scripts
pnpm run build:cli && pnpm run check:cli
node packages/axioth/bin/axioth.mjs --help
```

Set `AXIOTH_TEST_PG_URL` to include the PostgreSQL tests in `pnpm test`.

## License

[MIT](LICENSE). The licences of the packages bundled in the installable file are in its `THIRD-PARTY-NOTICES.txt`.
