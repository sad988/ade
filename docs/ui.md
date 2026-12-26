# The ADE screens

One layout for every width, Vietnamese copy. The approved prototype is `.artifacts/prototypes/ade-desktop-v1.html`.
`client/AdeView.tsx` holds where the person is (list, job, config, long form) and the live data; everything else is a component.

## Where it is shown

- **The Paseo project "ADE"** (`client/lib/home.ts`) is the home of ADE, next to the projects it works on: the tab "ADE"
  (`client/AdePanel.tsx`) of its workspace shows the jobs of every project. It is known by its exact name, has an empty folder of its own,
  and is not offered as a project for jobs. Make it with
  `mkdir ~/.paseo/ADE && paseo workspace create --path ~/.paseo/ADE --isolation local --title "Việc"`.
- **The same tab in every other workspace** starts with the jobs of its project, and "Việc mới" has that project chosen.
  A tab remembers its open job. One narrower than 640 px is laid out like a phone.
- **The screen** (`client/AdeScreen.tsx`) is what the sidebar and the Command Center open. With `home` in its params it goes on to the ADE
  workspace; without one it shows ADE itself. Each `home` value works once, so "back" does not lead there again.
- **At the start of Paseo** ADE opens by itself (`takeAppStart` in `client/web.ts`), on desktop and web only, once, and only when the
  app was not started at a place of its own (a link, a page that is loaded again). Phone apps are left out: a pressed notification starts
  them too, and ADE would cover what it leads to.

## Colors

Only colors of the Paseo theme. Each means one thing: green passed, foreground at work, amber needs the person, red error, dashed waiting.

## Việc: the list (`WorkList.tsx`)

- **Cần bạn trả lời**: the questions of every job, answered in place (`FlowQuestion`, `ResultQuestion`).
- **Đang chạy**: one block per flow, how many passed, and for how long the job runs.
- **Đang chờ** (`WaitingRows.tsx`): in the order the scheduler takes them. Drag the grip or press the arrows to change it
  (`ade.queue.reorder`), press a row to edit the job while nothing has touched it.
- **Đã xong**: the last ten with what came of them; all of them with a search field on demand.

A project filter, "Tạm dừng" and the way to the project config stand in the top bar.

## A job (`JobDetail.tsx`)

- **Luồng**: questions, the result, one line per flow with its four steps (`FlowTable.tsx`), the final tests, and what the person
  directed. A flow opens at the side (`FlowSide.tsx`), over the table when there is less than 980 px.
- **Trao đổi** is the forum, **Yêu cầu** what the job was given, **Nhật ký** agents, proofs and log.
- The box at the bottom directs the job, or the open flow. The forum has its own box, so it is not there on "Trao đổi".
- "…" holds: change and run again, save as template, copy the id, archive the worktrees, cancel or delete.

## Forms

- "Việc mới" (`JobForm.tsx`) needs a goal and a project. Priority has three levels, Thấp 2, Thường 5, Gấp 8; agents and job files still
  use 0–9, and a number of theirs stays as it is until a level is picked. The path of a `.json`, `.csv` or `.md` file, or a pasted
  list marked as one, is imported instead.
- `NewRunForm.tsx` is the long form: several workspaces, a specification, models for one job, "Sửa và chạy lại".

## Phones

`layout.compact` becomes the prop `touch`: targets of 44 px, inputs with 16 px text (iOS zooms in on smaller ones), names and steps of
a flow on two lines, and "Việc mới" as a button in the corner. `compact` on a button means a small button, not a phone.

## Links into the screen

Params: `runId` opens a job, `compose=1` (with `workspaceId`) the long form, `view=config` the project config, `home` goes to the ADE workspace. The old views
`kanban`, `runs` and `queue` open the list.

## Tests

What can be decided without rendering is in `client/lib/work-helpers.ts`, `job-form.ts`, `flow-helpers.ts` and `queue-helpers.ts`,
with tests of the same names.
