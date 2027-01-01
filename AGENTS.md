# AGENTS.md

Guidance for human and AI contributors working in this repository.

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.
The invariants and rules below record what has been decided so far. If you think one of them is wrong, say so and propose the change; do not work around it.

## 1. Purpose

Paperclip is a control plane for AI-agent companies.
The code and its tests are the source of truth for current behavior.
The focused docs under `doc/` are background. They can be out of date, so do not treat them as requirements when they disagree with the code or with the task.

## 2. Read This First

Read the doc that matches your change before you start:

| Your change touches | Read |
| --- | --- |
| Product behavior or scope | `doc/GOAL.md`, `doc/PRODUCT.md` |
| Setup, commands, testing, worktrees | `doc/DEVELOPING.md` |
| Schema, migrations, DB clients | `doc/DATABASE.md` |
| An Apps catalog connection | `doc/connections/CONNECTOR-PLAYBOOK.md` (the canonical connection authoring runbook) |
| Anything under `ui/` | `DESIGN.md` |

### Scoped repository rules

`rules/*.mdc` holds the architecture rules that reviewers apply to a pull
request. Each file starts with a short header: `description` is a one-sentence
summary of the rule, `globs` lists the files it covers, and `alwaysApply: true`
means it covers the whole repository.

You do not need to read the rule bodies before every change. List the headers to
see which rules exist and what each one asks for:

```sh
grep -E '^(description|globs|alwaysApply):' rules/*.mdc
```

Write the change so that it satisfies the descriptions of the rules that cover
your files. Read the full body of a rule only in these cases:

- You are making a design decision in the area the rule covers, such as adding a
  module, a background worker, or persisted state.
- The description does not tell you whether your change complies.
- A reviewer cites the rule.

These rules supplement this file and any applicable nested `AGENTS.md`
instructions. See [`rules/README.md`](rules/README.md) for rule authoring and
Greptile setup.

## 3. Repo Map

- `server/`: Express REST API and orchestration services
- `ui/`: React + Vite board UI
- `packages/db/`: Drizzle schema, migrations, DB clients
- `packages/shared/`: shared types, constants, validators, API path constants
- `packages/adapters/`: agent adapter implementations (Claude, Codex, Cursor, etc.)
- `packages/adapter-utils/`: shared adapter utilities
- `packages/plugins/`: plugin system packages
- `packages/skills-catalog/`: app-shipped skills catalog (`@paperclipai/skills-catalog`)
- `packages/teams-catalog/`: app-shipped teams catalog (`@paperclipai/teams-catalog`)
- `cli/`: `paperclipai` CLI package (published bin, agent-facing commands)
- `skills/`: Paperclip runtime/operational skills (not part of the app catalog)
- `doc/`: operational and product docs
- `doc/plans/`: dated repo plan docs, named `YYYY-MM-DD-slug.md`. A plan for a Paperclip issue goes in the issue's `plan` document instead.
- `rules/`: scoped repository rules (see section 2)

## 4. Dev Setup

```sh
node scripts/agent-preflight.mjs   # prepare a new or updated worktree
pnpm dev                           # API and UI at http://localhost:3100
```

Leave `DATABASE_URL` unset to use the embedded database. See "Agent worktree
preflight", "Start Dev", "Quick Health Checks", and "Database in Dev" in
`doc/DEVELOPING.md`.

## 5. Core Engineering Rules

1. **Keep changes company-scoped.**
   Every domain entity should be scoped to a company and company boundaries must be enforced in routes/services. The few instance-wide exceptions are listed in [`rules/company-scope-exceptions.mdc`](rules/company-scope-exceptions.mdc). Do not add another without adding it to that list.

2. **Keep contracts synchronized.**
   If you change schema/API behavior, update all impacted layers:
   - `packages/db` schema and exports
   - `packages/shared` types/constants/validators
   - `server` routes/services
   - `ui` API clients and pages

3. **Preserve control-plane invariants.**
   - Single-assignee task model
   - Atomic issue checkout semantics
   - Approval gates for governed actions
   - Budget hard-stop auto-pause behavior
   - Activity logging for mutating actions

4. **Keep behavior with its owning module.**
   Provider protocols, payload parsing, and feature-specific sequencing belong to the module that owns them. Shared code uses narrow, normalized contracts. Explain any substantive change outside the owning module. See [`rules/module-boundaries.mdc`](rules/module-boundaries.mdc).

5. **Keep deployment policy out of Core.**
   Do not hardcode Cloud allowlists, provider choices, or deployment-specific
   defaults here. Core provides generic, documented configuration mechanisms;
   the deployment repository supplies and owns its policy. Changing a Cloud
   policy must not require a Core code change. See
   [harness availability](doc/harness-availability.md) for an example contract.

## 6. Database Changes

Follow "Schema change workflow" in `doc/DATABASE.md`: edit the schema, run
`pnpm db:generate`, then typecheck.

## 7. Verification Before Hand-off

Run the smallest check that proves the change. The default local and agent path is:

```sh
pnpm verify
```

This selects affected Vitest files with the same conservative dependency policy
as CI. It includes committed, staged, unstaged, and untracked changes against the
merge base with local `origin/master` (or `master`), and it reuses passing checks
whose inputs are unchanged. Use `--base <ref>` for another base, `--explain` to
inspect the selection, and `--no-cache` for fresh execution. See "Incremental
local verification" in `doc/DEVELOPING.md` for how reuse and invalidation work.

Follow these rules:

- **Exit 2 means the change needs broader verification.** Run focused checks and
  report any gaps. CI can provide broader coverage. Use `pnpm verify --full`
  to request the full local Vitest suite. Do not automatically follow exit 2 with a full
  local run.
- **Do not default to repo-wide checks.** Do not run repo-wide typecheck, build,
  or test on every heartbeat when a narrower check is enough to prove the change.
  Use the broad checks below only when they resolve an actual remaining gap, such
  as a local platform fault or explicit full-suite qualification.
- **Browser suites stay opt-in.** Run `pnpm test:e2e` and
  `pnpm test:release-smoke` only when your change touches them or when you are
  explicitly verifying CI/release flows.
- **Report verification for the final revision.** Run the relevant local checks
  and record the scope, revision, environment and results of local checks and CI.
  Reuse valid results where possible. Disclose missing coverage and failures
  in the [pre-merge report](#решение-владельца-перед-слиянием). Keep release,
  browser and platform-specific verification separate from local test results.
- **Evidence expires.** After edits or a rebase, rerun affected checks and
  invalidate evidence whose inputs or required coverage changed. Failed or
  interrupted attempts are never passes.
- **Report gaps.** If anything cannot be run, explicitly report what was not run
  and why.
- **Attach deliverables.** When you work a Paperclip issue and produce a file for
  the user to inspect, attach it as the `paperclip` skill and
  `doc/AGENT-ARTIFACTS.md` describe. A local filesystem path is not enough.

Broad local checks:

```sh
pnpm -r typecheck
pnpm test:run
pnpm build
```

`pnpm test` and `pnpm test:run` run the full suite. If memory is limited, use
`node scripts/typecheck-low-memory.mjs` instead of `pnpm -r typecheck`. See
"Typecheck memory" in `doc/test-infrastructure.md`.

### Постоянная KVM для локальных тестов Paperclip

На хосте `dev-work` используй выделенную ВМ `paperclip-linux` для Linux-тестов
Runner, которым нужны Bubblewrap и сетевые пространства имён. Если хост
возвращает `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`,
повтори затронутый набор в этой ВМ. Не отключай изоляцию и не меняй защиту
хоста. ВМ `axon-pm-linux` принадлежит другому проекту.

ВМ и её диск постоянные. Не удаляй и не пересоздавай их при уборке.
Инструкция по обновлению тестовой копии лежит в
`~/.local/share/axon-test-vm/paperclip-linux/README.md`. Проверь исходное
состояние ВМ. Если она остановлена, запусти её и дождись доступности SSH.

```sh
vm="$HOME/.local/share/axon-test-vm/paperclip-linux/vm"
"$vm" status
# Только для остановленной ВМ
"$vm" start
"$vm" ssh 'hostname && bwrap --unshare-all --ro-bind / / -- /bin/true'
```

Перед запуском сверь ревизию и зависимости в госте с проверяемой версией.
Не переноси секреты, домашний каталог, данные рабочего экземпляра или чужие
рабочие копии. Для проверки изоляции команд выполни команду из корня репозитория.

```sh
test "$(git rev-parse HEAD)" = "$("$vm" ssh 'cat ~/source-sha')" &&
  "$vm" ssh 'cd ~/paperclip/server && export PATH="$HOME/bin:$PATH" && node ../node_modules/vitest/vitest.mjs run --maxWorkers=1 src/services/native-runtime/runner-bridge-tools.test.ts'
```

Запиши SHA, результаты и пропуски отдельно для хоста и гостя. Если ты
запустил ВМ и на ней нет других задач, выполни `"$vm" stop` и проверь
`"$vm" status`. Оставь ранее работавшую ВМ включённой.

### Решение владельца перед слиянием

Перед слиянием каждого PR, в том числе в `develop` и `master`, сначала покажите
владельцу короткий отчёт прямо в чате. Укажите:

- номер PR, исходную и целевую ветки, текущие SHA `head` и `base`;
- что внедряем, что изменится для пользователей и агентов, какие данные затронуты;
- какие локальные проверки прошли, что показал CI для этих SHA, что упало,
  ещё выполняется или не проверено;
- известные риски, последствия для пользователей и рекомендуемое действие.

После отчёта спросите владельца, сливать ли PR сейчас, ждать результатов CI
или сначала исправить замечания. Дождитесь явного ответа. Успешный CI сам по
себе не разрешает слияние. Если полный CI не прошёл или результат неизвестен,
для слияния нужно явное согласие владельца принять перечисленные риски.
Сохраните фактический статус проверок и соблюдайте ограничения защиты ветки.

Перед слиянием повторно сверьте SHA и результаты проверок. Если изменился
`head` или `base` либо обнаружились новые риски, обновите отчёт и снова
запросите решение. Для выкладки в прод требуется отдельное разрешение.

### Как проверить Paperclip CI через API

Откройте PR из ветки `AlexDev1/paperclip` и переведите его из Draft в Ready for review.
Служба опрашивает GitHub примерно раз в минуту. Новый коммит в ветке PR или в целевой ветке запускает новую проверку.

Нужны `gh`, `glab`, `jq`, подключение к внутренней сети или VPN и личный доступ к закрытому проекту Paperclip в GitLab.
Получите у оператора значения `PC_GITLAB_HOST` (имя узла), `PC_GITLAB_PROJECT_PATH` (путь с группой), `PC_GITLAB_PROJECT_ID` (числовой ID проекта) и `PC_GITLAB_RUNNER_ID` (ID выделенного раннера). Экспортируйте эти переменные в текущей оболочке.
Если оператор уже подготовил ваш локальный файл `~/.config/paperclip/ci.env`, проверьте его содержимое и выполните `source ~/.config/paperclip/ci.env`. Не добавляйте этот файл в Git.
Если ещё не вошли, авторизуйтесь под своей учётной записью. Для чтения API GitLab используйте личный токен с правом `read_api`.
Вводите токен только в запросе `glab`. Не отправляйте его в чат.

```bash
gh auth login --hostname github.com
glab auth login --hostname "$PC_GITLAB_HOST"
```

В Bash или Zsh замените `5` на номер PR и выполните весь блок.
Он только читает данные. Номер запуска берётся из статуса текущего коммита PR.

```bash
(
set -eo pipefail
: "${PC_GITLAB_HOST:?}" "${PC_GITLAB_PROJECT_ID:?}" "${PC_GITLAB_RUNNER_ID:?}"
PR=5
REPO=AlexDev1/paperclip
PULL=$(gh api --hostname github.com "repos/$REPO/pulls/$PR")
HEAD_SHA=$(jq -er '.head.sha' <<<"$PULL")
BASE_SHA=$(jq -er '.base.sha' <<<"$PULL")
jq '{state,draft,head:.head.sha,base:.base.sha,branch:.base.ref}' <<<"$PULL"
STATUS=$(gh api --hostname github.com "repos/$REPO/commits/$HEAD_SHA/statuses?per_page=100" |
  jq --arg ctx "GitLab CI / Paperclip PR #$PR" 'first(.[] | select(.context==$ctx and .creator.login=="AlexDev1") | {state,description,updated_at}) // {}')
jq . <<<"$STATUS"
PIPE=$(jq -er --arg base "${BASE_SHA:0:8}" '
  select(.state=="success" or .state=="failure") |
  .description | capture("base "+$base+" · GitLab #(?<id>[0-9]+)$").id' <<<"$STATUS") ||
  { echo "Нет результата для текущих ревизий. Проверьте статус и повторите запрос позже."; exit 2; }
read_paperclip_gitlab() {
  glab api --hostname "$PC_GITLAB_HOST" --method GET "projects/$PC_GITLAB_PROJECT_ID/$1"
}
glab api --hostname "$PC_GITLAB_HOST" --method GET "projects/$PC_GITLAB_PROJECT_ID" |
  jq -e --arg path "${PC_GITLAB_PROJECT_PATH:?}" '.path_with_namespace == $path' >/dev/null
RUN=$(read_paperclip_gitlab "pipelines/$PIPE")
jq '{id,status,ref,sha,web_url}' <<<"$RUN"
CONFIG_SHA=$(jq -er '.sha' <<<"$RUN")
read_paperclip_gitlab "repository/files/.gitlab-ci.yml/raw?ref=$CONFIG_SHA" |
  grep -E '^  (PC_PR|PC_HEAD|PC_BASE|PC_MODE|PR_SHA|DEVELOP_SHA):'
read_paperclip_gitlab "pipelines/$PIPE/jobs?per_page=100&include_retried=false" |
  jq -r 'sort_by(.name)[] | [.id,.name,.status,.runner.id,.web_url] | @tsv'
)
```

Для отчёта проверьте результат CI по всем трём условиям ниже. Код завершения команды показывает только то, удалось ли получить данные.
Сообщайте об успешном полном CI лишь при выполнении всех трёх условий.

1. Во втором блоке JSON поле `state` у статуса GitHub равно `success`. В ответе GitLab поле `status` пайплайна тоже равно `success`. В первом блоке `state` описывает сам PR.
2. GitLab `sha` указывает на конфигурацию CI. В ней `PC_PR` совпадает с номером PR, `PC_HEAD` и `PC_BASE` полностью совпадают с `head` и `base` из GitHub. Нужен `PC_MODE full`. Режим `probe` проверяет только связь и контракты.
3. На раннере с ID `$PC_GITLAB_RUNNER_ID` прошли `contracts`, `focused`, `typecheck`, `build`, `tests` и `report-success`. У каждого статус `success`. Пропуск `report-failure` при успехе ожидаем.

В первом запуске для PR №5 поля назывались `PR_SHA` и `DEVELOP_SHA`, а задание `focused` называлось `communication`. Следующий запуск был `probe`.

При `pending` или пустом статусе укажите это в отчёте. Если ждёте CI, повторите запрос через минуту. При `failure` откройте `web_url` упавшего задания.
Исправление отправьте обычным push в ветку PR. При `error`, ошибке API или несовпадении ревизий проверка не подтверждена.
Передайте оператору номер PR, `head`, `base` и доступные ID запуска и задания. Не публикуйте внутренние логи в публичном PR.

### Maps and Storybook

The [feature map](maps/feature-map/README.md) and the sibling
[agent access map](maps/agent-access-map/README.md) are optional references for
user entry points, agent entry points, permission boundaries, verification
recipes, and coverage gaps. They record coverage scope, not proof that a live
journey passed. Routine fixes, polish, refactors, and test changes do not require
map updates. When you do edit a map, follow
[the feature-map scope rule](rules/feature-map-scope.mdc) and
[the map contract](maps/README.md), then run `node scripts/check-maps.mjs`.

After story or recipe changes, update the affected source annotations or recipe
and run `node scripts/storybook-catalog.mjs`. Indexes are generated and ignored;
never commit them. See the [Storybook feature catalog](maps/storybook-map/README.md)
for the full workflow. Structural checks are not production acceptance.

## 8. API and Auth

Every route under `server/src/routes/` that reads or writes company data checks
company access and actor permissions, logs mutations to the activity log, and
returns consistent HTTP errors. See [`rules/api-route-expectations.mdc`](rules/api-route-expectations.mdc).

## 9. UI Expectations

- Keep routes and nav aligned with available API surface
- Use company selection context for company-scoped pages
- Surface failures clearly; do not silently ignore API errors
- Follow `DESIGN.md` for every UI design decision, including the token-only rule and form footers.

## 10. Fixing a Bug

When you are asked to fix a bug, attempt to use test-driven development and prove the fix red-green:

1. Reproduce the error yourself.
2. Write a test that fails because of the bug.
3. Write the fix.
4. Run the test and confirm that it passes.
5. Verify that the fix worked: repeat the reproduction from step 1 and confirm that the error is gone.

## 11. Pull Requests

Fill in every section of [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md), however you create the pull request. Do not write an ad-hoc body. See "PR Requirements" in `CONTRIBUTING.md` for the details and thinking-path examples.

## 12. Definition of Done

A change is done when all are true:

1. Behavior matches what the task asked for and preserves the invariants in section 5
2. Relevant local verification and CI results for the final revision are reported, including any gaps. Before merging, obtain the owner's explicit decision after the report in section 7.
3. Contracts are synced across db/shared/server/ui
4. Docs updated when behavior or commands change. `doc/DEVELOPING.md` holds setup, commands, and everyday workflow only, and `doc/DATABASE.md` holds database setup and the rules for every schema change. Put a note about how a subsystem behaves in that subsystem's doc (see "More documentation" in `doc/DEVELOPING.md`), or leave it in the PR description when the code and tests already say it.
5. PR description follows the [PR template](.github/PULL_REQUEST_TEMPLATE.md) with all sections filled in (including Model Used)

## Graphify

The local Graphify index lives at `graphify-out/graph.json`. Install the CLI and local MCP with `uv tool install 'graphifyy[mcp,sql,terraform]==0.9.50'`, then build the index with `graphify extract . --code-only --no-cluster --max-workers 4`.

- Follow the workspace's CodeGraph rule when a `.codegraph/` index exists. Use `graphify query "<question>"` when the Graphify index is available and CodeGraph is unavailable, or when the user asks for Graphify.
- Use `graphify path "<A>" "<B>"` for paths, `graphify explain "<symbol>"` for related symbols, and source files to confirm graph findings.
- Refresh the graph with `graphify extract . --code-only --no-cluster --max-workers 4` when the indexed source changes and an updated graph is needed.
- Use the installed Graphify skill for explicit Graphify requests. Keep extraction local and code-only unless the user requests semantic indexing.
