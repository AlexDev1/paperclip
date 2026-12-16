# Communication reports

Paperclip can render structured reports for a task or conversation. An agent can
read the presentation policy, submit a report and check its status through
Runner, MCP or the CLI. See [the Paperclip skill](../skills/paperclip/SKILL.md)
for the commands.

The company controls the mode. Projects and roles can refine presentation
parameters such as the HTML length threshold. Task preferences can request a
diagram, HTML or a text-only result. In off mode, external replies pass through
with their usual formatting. Observe also leaves external replies as written,
and users can still request a report. Enforce applies formatting and link
filtering to external replies. When a report requests a diagram, the system
checks that the submitted report contains one.

Reports can include diagrams, charts and typed source references. Share a link
to an approved public pull request as a source in the report or in the task
thread. Reports and their downloads require access to the task or conversation.
External summaries omit links whose audience cannot be verified.

A queued report has a status URL. HTML is available after rendering and
publication. The report exposes Markdown when rendering fails or when the
user requests text-only output. Authorized board users can retry a failed
render. Submitting a new version uses the report's own revision. Tasks retain
their existing plan document, assignment, checkout and approval rules.
