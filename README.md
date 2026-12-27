# Parly

**A search that forks a live machine for every action, and merges the branches that reach the same state.**

An AI agent can try thousands of paths. Many end in the same place. Parly
stops paying for the same place twice.

What it runs here is a simulated mix of ingredients. Coding agents and app
testing are ideas we have not built.

Built on [virtax](https://virtax.dev) for the virtax hackathon, December 2026.

## The problem

An agent exploring a space of experiments, say mixing reagents or DNA variants,
branches on every choice. Each branch needs its own running environment,
because the simulator holds state in memory that cannot be rolled back cheaply.

Forking a machine per branch is now well understood. We found no system for
forking live machines that does the other half: **different paths constantly
arrive at the same state.** Adding B then C gives the same mixture as adding
C then B. Every one
of those duplicates costs a machine and, far worse, costs the entire subtree
underneath it, explored again from scratch.

Recent systems make branching a live environment fast:
[TimeTravelContainer](https://arxiv.org/abs/2611.32255) live-forks a running
container, [StateFork](https://arxiv.org/abs/2609.38648) separates the
exploration policy from how state is saved and restored, and
[PicoVMs](https://arxiv.org/abs/2612.16603) is a machine design for branching
and replaying environments. They provide the branching; we found none that
describes merging live branches that reach the same state.

Skipping a state you have already reached is, by contrast, the standard
method of model checking, and it has been done on real implementations rather
than models for a long time.
[CMC](https://www.usenix.org/legacy/events/osdi02/tech/musuvathi.html)
(OSDI 2002) model-checks unmodified C implementations by saving and restoring
each process's state, computing a small signature of every
state and skipping any signature it has seen, with a hand-written traversal to
make equivalent heaps hash alike; it found 34 errors in three AODV
implementations that way. The same pattern reaches real systems elsewhere:
[MET](https://arxiv.org/abs/2204.14129) drives real implementations of
replicated data types through systematically permuted message orders taken
from a model checker.
So the idea of collapsing duplicate states is not ours and we do not claim it.
What we did not find is anyone doing it with whole virtual machines, forked
while running, where a duplicate costs not a slot in a hash table but a live
machine and every machine beneath it. That is the pitch in one line: they
make forks cheap, and Parly needs fewer of them.

## What Parly does

1. Every branch is a virtax machine with the simulator already running.
2. To try an action, the branch is **forked**: a point captures memory, CPUs,
   devices and disks at one instant, and a second machine starts from that
   point. Nothing is copied up front, because the point and the disk under it
   are copy-on-write: the disk copy a fork makes takes about 125 ms on our
   server, which is the cost of asking for it rather than of moving a disk's
   worth of bytes. The child carries on with the simulator loaded and the
   full history applied, and replays nothing.
3. The child applies the action and reports its state.
4. The state is reduced to a **canonical key** that ignores the path: the
   component amounts, sorted and bucketed to a tolerance, plus any observables
   the simulator declares.
5. If that key is already in the graph, the branch has **merged**. The edge is
   recorded, so the path is not lost, and the machine is given straight back.
   The subtree under that state is explored once, not once per path.
6. A branch whose actions have all been tried hands its machine back. If the
   search later needs a state whose machine has gone, it forks the root and
   repeats the route to it: the one place anything is replayed, and it is
   counted and reported.
7. The search stops at a target state, or at a set depth, state count or
   machine budget.

The search tree becomes a search graph, and each distinct state is expanded
once, however many paths reach it. A machine is still forked for every action
tried: the depth-5 full search starts 636 machines to find 256 states. What
the merge saves is not the fork, it is everything under a state that would
otherwise be explored again.

## What it does to the numbers

The comparison is against a plain tree search over the same space, in the
same order, under the same stopping rule, counted the same way: in actions,
because a tree search forks once per action too. It just cannot tell that two
of them landed on the same state.

Searching the whole space, five reagents, with no limit on machines:

```
depth   Parly actions   tree actions   saved   states   merged back
3                 105            155   32.3%       56            50
4                 280            780   64.1%      127           154
5                 635          3,905   83.7%      256           380
```

The saving grows with depth, which is the point: a duplicate state costs not
just its own machine but the whole subtree under it, and the deeper the
search, the larger that subtree.

Reproduce any row with `PARLY_FULL=1 npm run check -- 3`, or 4, or 5.

With a limit on machines, the same full search costs more than its actions:
a state whose machine was handed back is rebuilt by replaying its route. At
depth 5 with 24 machines it takes 877 steps and 699 forks rather than 635 of
each, because 64 rebuilds replay 242 steps. Against the tree search's 3,905
that is 77.5% of the steps and 82.1% of the forks saved, not 83.7%. The run
prints all three, because counting only the actions would hide the replays.
Reproduce it with `PARLY_FULL=1 PARLY_MAX_LIVE=24 npm run check -- 5`.
`npm start` uses a limit
of 24 by default but also stops at the first target, where nothing is deep
enough to be rebuilt, so the replays only appear with `PARLY_FULL=1`.

**The default run stops at the first target instead, and there the saving is
smaller: 139 actions against the tree search's 194, 28.4%.** A search that
stops early never reaches the depth where duplicates pile up. Both numbers
are here because quoting only the first would be unfair, and a judge who
reruns it would find out.

### It also fits on a small server

A branch costs memory while it waits, so the search holds no more machines
than it is allowed. A state whose machine is handed back is not lost: the
route to it is in the graph, so it is made again by forking the root and
repeating that route.

Capping the fleet costs replays, not answers. The full depth-5 search:

```
machines allowed   states found   merged back   rebuilt   steps   forks
no limit                    256           380         0     635     635
24                          256           380        64     877     699
```

That matters because 512 MiB a machine against a 32 GiB server is at most 64
machines, before the server's own use, and the uncapped depth-5 search peaks
at 73.

### The same search through the real SDK

virtax ships a fake control plane (`virtax/testing`) that the real SDK talks
to over the wire. `npm ci && npm run check:sdk` runs the engine through the
real client against it. The client and its calls are real; the control plane,
machines, points and memory are not. It can accept a call that would leave a
damaged machine on a real cluster, which is what `npm run check:fork` is for.

It gives the same answer, action for action. The run that stops at the
target:

```
                    stand-in   real SDK
actions tried            139        139
distinct states           78         78
branches merged back      62         62
machines started         140        140
machines left behind       0          0
```

A shallower run matches too: at a depth limit of 3 both take 105 actions,
find 56 states and merge 50 branches back. Capped at three machines it still
finds all 56, paying 20 rebuilds, so the rebuild path goes through the real
client too. Those two are `PARLY_FULL=1 npm run check:sdk -- 3` and the same
with `PARLY_MAX_LIVE=3`: the check scripts take their depth as an argument,
and `PARLY_DEPTH` moves only `npm start`.

What that does and does not show: the client is real, and the calls and their
order are real. The control plane and the memory are not, so a refusal here
is the fake's, not a cluster's. The fake runs nothing inside a machine, so a
stand-in supplies what the simulator would hold, and the vessel check passes
there without proving anything about forking. It did once catch that stand-in
handing a child the wrong memory, which is the half of the claim a fake can
test: the check fires when inheritance is missing. Whether a real fork
carries it is shown on the server, below.

`npm run check:fork` checks the two things a fake cluster cannot: that the
child is created from the point just captured, and that the fork copies the
frozen boot disk belonging to that point rather than the parent's live disk.
The parent is running again by the time the copy is made, so its disk has
moved past the memory in the point, and a machine resumed from memory of one
moment with files of another can find its files broken. The fake accepts
either; on a real cluster only one gives a sound machine.

After teardown the cluster holds no machines, no disks, no points and no
networks. A fork
that fails part way takes back the disk and the point it made, and anything
the cluster refuses to take back is named in a warning rather than quietly
left running.

Ctrl-C does the same. Three runs on the real cluster were interrupted by a
Ctrl-C sent through a real terminal. The first was a depth-3 search stopped
47.8 s in, with eight machines, eight disks and a network listed twenty
seconds earlier; it printed "stopping, handing the machines back" and ended
3.0 s later with exit code 130, leaving the cluster with no machines, disks,
points or networks. Two more, interrupted about six seconds after the root
booted, ended the same way in 2.1 s and 1.8 s. Three interruptions are not a
proof about every moment, but each of them handed everything back. A run
interrupted this way also prints "already handing the machines back,
please wait" from a single press, because the signal reaches the runner
twice when it is started through npm; the guard that makes the second press
harmless is why that line exists.

`npm run check:cleanup` makes calls fail, loses replies and stops part way, on
the fake cluster, and counts what is left. In one of its eight cases the
teardown cannot list the disks, so it cannot finish: it says so and leaves the
empty network behind. The other seven end with nothing on the cluster at all.

The fork time it reports there is the client's own cost against an in-memory
cluster and says nothing about forking, so it is not quoted here. Real fork
timings are in the next section.

### On a real server

Two runs on 26 December 2026, on a Vultr VX1 with 2 vCPUs and 8 GiB, Ubuntu
24.04, kernel 6.17, virtax 0.1.21, built by `scripts/install.sh all`, driven
from a laptop over an SSH tunnel. Both searched the whole space at a limit of
8 machines of 512 MiB, so one table holds them:

```
                          depth 3   depth 4
actions tried                 105       280
distinct states                56       127
branches merged back           50       154
states rebuilt                 10        40
forks                         115       320
steps                         125       390
machines started              116       321
machines at once (most)         8         8
forks that failed               0         0
wall clock                  225 s     612 s
```

Each found the same states as the stand-in, by the same first routes, and
merged the same branches: 56 and 50 at depth 3, 127 and 154 at depth 4,
compared one by one from the two logs. Against the tree search's 155 and 780
actions:

```
            actions saved   forks saved   steps saved
depth 3             32.3%         25.8%         19.4%
depth 4             64.1%         59.0%         50.0%
```

The three columns differ because a state whose machine was handed back is
rebuilt by replaying its route: 10 rebuilds at depth 3, 40 at depth 4. All
three are given for the reason the capped runs above give them, and the
saving still grows with depth on every one of them.

A fork took 560 ms on average at depth 3 and 543 ms at depth 4: about 165 ms
to capture the point, 125 ms to copy the disk, 260 ms from create to running.
Those are this server's numbers, measured over a tunnel, not virtax's.

The limit of 8 rather than the default 24 was a choice, not a measurement: 24
machines at 512 MiB each would be 12 GiB on a host with 7.7 GiB, so we stayed
well inside. In the event there was room to spare. Sampling the whole server
every three seconds through the depth-4 run, virtax included, memory peaked
at 2.1 GiB with 8 machines alive, far less than 512 MiB apiece, because a
fork shares its parent's memory until one of them writes to it.

`vx node list` reported this cluster's ingress node as dead. Parly does not
use ingress and the runs were unaffected; we did not find out why.

## Does a fork really carry the vessel?

Everything here rests on one claim: a forked machine carries on with the
simulator's memory, rather than starting over. So the program checks it on
every step instead of asserting it once.

The server inside the root machine makes a random id when it starts and
counts the actions it applies. Both live only in memory, and both come back
with every answer. A machine that had rebooted, or a fork that was really a
fresh boot, would report a different id and a count starting again. The
runner checks both on every step and stops the search if either is wrong:

```
b31-C reports boot 7f3a..., not 1c88...: this machine did not carry the
root's memory
```

One machine boots in a whole run. Every other machine is a fork, and reports
the first one's id.

**On a real cluster, it holds.** Before the search was run at all, a separate
program forked a running machine on the server by hand and compared the two.
The child reported the parent's random id, its count of 3, the same process
id and the same kernel boot id, and held a 5 MB file written seconds before
the capture, intact. Afterwards the two moved apart, 3 and 4, and a fork of
the fork carried on from 4. That last part matters as much as the first: a
fork that inherits but cannot then diverge would be useless for a search.

Across the two runs above, all 515 steps passed the check, and within each
run every machine reported that run's one boot id:
`53b9abe6-6605-4da9-b66f-6ad8035cb89f` at depth 3 and
`88353ac0-584f-453c-81fc-56725e7f7d43` at depth 4. On the fake control plane
the memory is simulated, so the check passes there without proving anything;
on the server it is the claim, tested 515 times.

### Where routes genuinely differ

Two routes to the same vessel merge. Some sequences genuinely do not reach
the same vessel, because reactions compete for the same reagent: A,B,B,C
leaves AB and BC, while A,B,C,B leaves ABC and a spare B. Those are different
states and Parly keeps them apart. The claim is not that order never matters;
it is that it often does not, and that a search which cannot tell pays for
every duplicate.

### Why a graph and not a tree

A tree search treats "add B, then C" and "add C, then B" as two different
places, because it remembers how it got there. They are not: the vessel holds
the same thing either way. Parly throws the route away when deciding what a
state is, so the two become one node with two arrows into it, and the work
underneath is done once.

Model checkers have done this for years, as credited above, because the same
explosion happens when exploring the paths of a program. We found no system
doing it with live virtual machines, where the gain is larger: a duplicate
costs not just a slot in a table but a whole machine, and every machine under
it.

## What this repo contains

| Path | What it is |
| --- | --- |
| `src/state.ts` | Canonical state keys: the merge rule |
| `src/virtax.ts` | Fork, step and discard, over the virtax SDK |
| `src/search.ts` | The fork-and-merge search itself |
| `sim/mix.ts` | The example experiment that runs inside each machine |
| `test/local-run.ts` | The same search against a stand-in, so it runs with no server |
| `test/fake-run.ts` | The same search through the real SDK, on virtax's fake control plane |
| `test/fork-disk.ts` | Checks that a fork starts from the point just captured and copies that point's frozen disk, not the parent's live one |
| `test/cleanup.ts` | Makes calls fail and stops part way, and counts what the teardown leaves behind |
| `src/eventlog.ts` | Writes every event of a run, with times, one JSON object a line |
| `tools/graph.ts` | Draws the search graph from that log, so the picture is of the real run |
| `runs/2026-12-26-depth3/` | The log of the real depth-3 run above and the graph drawn from it. Redraw it with no server: `node --experimental-strip-types tools/graph.ts runs/2026-12-26-depth3/run.jsonl graph.svg` |
| `runs/2026-12-26-depth4/` | The same for the real depth-4 run, on the same server at the same limit |
| `src/env.ts` | Reads whole numbers from the environment, so a typo is a complaint |
| `src/run.ts` | The runner against a real cluster |
| `scripts/install.sh` | Prepares a bare server, writes the cluster file and runs virtax's own installer |

## Running it

You need one server with Ubuntu 24.04, `/dev/kvm`, Secure Boot off,
passwordless sudo and your SSH key, reached as `user@address` with an IPv4
address rather than a hostname, and that address has to be on the server's
own network card. The kernel does not have to be new: `all` installs 6.17
itself and reboots once.

```
bash scripts/install.sh check user@203.0.113.10   # looks only, changes nothing
bash scripts/install.sh all   user@203.0.113.10   # installs the cluster
```

Then, in one terminal, open the tunnel and leave it running:

```
ssh -N -L 7400:127.0.0.1:7400 user@203.0.113.10
```

and in a second terminal, with the server's address in place of the example:

```
export VIRTAX_API=127.0.0.1
export VIRTAX_API_KEY="$(cat .virtax/.virtax-state/api-key)"
npm ci && npm start
```

`scripts/install.sh all` ran on a real server for the first time on 26
December 2026, on a fresh Vultr VX1 with Ubuntu 24.04, and built the cluster
without a correction: kernel 6.17, virtax 0.1.21, `/dev/kvm` and nested
virtualisation still there after its one reboot, and port 7400 closed when we
tried it from outside.

The script asked for the latest release then, which was 0.1.21; it now names
that version, and that change has been dry-run but not run again on a fresh
server.

Everything reported here ran with virtax 0.1.21 on both sides, and the
install script installs that release: the same installer, the same cluster
and the same SDK this repo pins. Set `VIRTAX_RELEASE` to try another; we
have not.

What `npm start` reads from the environment:

| Variable | Default | What it does |
| --- | --- | --- |
| `PARLY_DEPTH` | 5 | how many actions deep the search may go |
| `PARLY_MAX_LIVE` | 24 | most machines alive at once, at least 3 |
| `PARLY_FULL` | unset | `1` searches the whole space instead of stopping at the target |
| `PARLY_IMAGE` | `docker.io/library/node:22-slim` | the image the root machine boots |
| `PARLY_LOG` | unset | a path to write every event to, with times |

The default limit of 24 machines wants more memory than a small server has.
The two runs reported above, on a server with 8 GiB, were:

```
PARLY_DEPTH=3 PARLY_FULL=1 PARLY_MAX_LIVE=8 PARLY_LOG=run.jsonl npm start
PARLY_DEPTH=4 PARLY_FULL=1 PARLY_MAX_LIVE=8 PARLY_LOG=run.jsonl npm start
```

One limit is not an environment variable: the search stops at 500 distinct
states. It is a guard rather than a setting that bites, since depth 5 finds
256 states and depth 6 finds 474, but if it is ever reached the run says
"reached the limit of 500 states, so the search is incomplete" and the states
still waiting are never expanded.

Drawing the graph of a run:

```
PARLY_LOG=run.jsonl npm start
node --experimental-strip-types tools/graph.ts run.jsonl graph.svg
```

Every node and arrow in that picture comes from the log of the run, not from
a sketch of how it ought to look, and the server does not have to stay up
while it is drawn. Its caption carries the run's own settings and the boot id
the root machine reported, so a picture names the run it came from; a graph
drawn from `npm run check`, which has no machines, is captioned as the
stand-in instead. If the log names a state it does not hold, because a run
was interrupted while writing, the tool says how many lines it could not
draw rather than drawing a picture that looks whole.

Run `check` first: it reports the architecture, the kernel, `/dev/kvm`,
Secure Boot, memory and the network card, and changes nothing. `all` is meant
for a fresh server: it updates Ubuntu, installs a 6.17 kernel and reboots
once, waiting for the server to come back and refusing to carry on if it
returns on the old kernel. It finds the network card, writes the cluster file
itself and sets the API to listen on loopback and the cluster's own private
address, never the public one, so nothing is edited by hand.

The API has no TLS, so reach it through the SSH tunnel above and never point
`VIRTAX_API` at the server's public address: the key would go in the clear.
The install script keeps the API off the public address, so port 7400 never
faces the internet and the tunnel reaches it from the server's side. The
machines need no internet of their own.

## Where it falls down

**If the computer driving the search loses its connection, the machines keep
running.** This happened to us: a laptop driving a depth-4 run slept, the
tunnel went with it, and Parly could not reach the API to clean up. It
noticed, tried, failed, exited with code 1 and named in a warning the seven
machines and one network it could not remove. Nothing on the server
restarted or broke, and nothing was wrong with the run; those seven machines
simply kept running, holding the server's memory, until we removed them more
than ten hours later. The same search, run again on the same server with the
laptop kept awake, finished and handed everything back: it is the depth-4
column above.

Every machine a run makes carries that run's tag in its name, so they are
easy to find and remove afterwards by hand, and the run's warning names
them. What would fix it properly is a machine that expires by itself, and
virtax 0.1.21 has no such option on `machine.create`, so Parly cannot ask
for one. Until it does, a long run wants a driver that will not sleep.

**Merging only pays when the state forgets how it got there.** A mixture
does: it holds amounts, not a history, so two orders of the same reagents are
genuinely the same vessel. Many interesting things do not. We tested this
rather than assuming it, on seven small rule-based trading agents given a
tree of market events in different orders, and counted how much merging would
save. With events where nothing happens left out, five events deep, merging
saved 91.5% of the steps for an agent that never trades, and 57.2% for one
that sells after a fall and never buys back. For the four that keep trading
on a rule and a limited memory, or none, it saved 0 to 2%: they trade at
different prices along the way, so even their cash records the route. For one
that remembers every price it saved nothing. Rounding the
states until they match does raise the figure, and that is exactly the
rigging a reader should not trust. So Parly suits a search whose states are
positions, not journeys, and that is a property of the thing being explored
rather than something Parly can fix. (That experiment is a throwaway script
rather than part of this repo; it is reported here because it argues against
us, not for us.)

**The depth-6 search does not finish against virtax's fake control plane.**
Node's HTTP/2 client gives up after about a thousand cancelled streams, which
is a property of the fake and the client rather than of Parly or a cluster;
depth 6 on a real cluster is untested, and nothing here claims it.

**The limits on a run are the server's, not the search's.** The figures
above were measured at eight machines at once, a limit we chose to stay well
inside 7.7 GiB at 512 MiB each, not one we found by reaching it. Nothing
here says what Parly does on a large cluster, because we have not had one.

## Licence

MIT, in `LICENSE`. The virtax SDK and the packages it depends on keep their
own licences.

## What is new, and what was not

Everything here was written for this hackathon, from 25 December onwards: no
earlier code of ours went into it. The only third-party code is the virtax
SDK and the packages it depends on, 35 in all, each under its own licence.
The reaction network in `sim/mix.ts`, the canonical state key, the search and
the install script are all ours.
