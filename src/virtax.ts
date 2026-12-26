/**
 * The thin layer over virtax that the search uses.
 *
 * A branch is a running machine. Forking a branch captures a point (memory,
 * CPUs, devices and disks at one instant) and starts a second machine from
 * it. The child carries on with the simulator already loaded and the whole
 * history already applied, so a fork replays nothing. Nothing is copied up
 * front either: the point and the disk under it are copy-on-write. (The one
 * thing that does replay is a rebuild in search.ts, when a state's machine
 * was handed back and the search comes back to it.)
 */

import { connect } from "virtax";

export type Client = Awaited<ReturnType<typeof connect>>;

export type Branch = {
  id: string;
  machine: any;
  /** the boot disk this branch was given, which goes when the branch does */
  disk?: any;
  /** how many steps have been taken in this branch */
  steps: number;
};

export type ForkStats = {
  forks: number;
  /** capture to child running, summed. Not the parent wait, not the cleanup. */
  forkMs: number;
  /** the three parts of a fork, summed */
  captureMs: number;
  copyMs: number;
  startMs: number;
  machinesStarted: number;
  machinesStopped: number;
  /** the most machines held at once, which is what the server has to fit */
  peakMachines: number;
  /** forks that failed and were cleaned up */
  forksFailed: number;
  /** actions applied inside machines, replays of a rebuild included */
  steps: number;
};

export type FleetOptions = {
  cpus: number;
  /** bytes; the SDK exports MiB() and GiB() to build it */
  memory: number;
  networkName: string;
  /** what the root machine runs; a fork inherits it from the point */
  command: string[];
  /** how long any single wait may take before it is given up, in ms */
  waitMs?: number;
  /** how long a command inside a machine may run, in seconds */
  stepSeconds?: number;
};

const DEFAULT_WAIT_MS = 120_000;

export class Fleet {
  readonly stats: ForkStats = {
    forks: 0,
    forkMs: 0,
    captureMs: 0,
    copyMs: 0,
    startMs: 0,
    machinesStarted: 0,
    machinesStopped: 0,
    peakMachines: 0,
    forksFailed: 0,
    steps: 0,
  };

  private client: Client;
  private network: any;
  private opts: FleetOptions;
  /** every machine this fleet has made and not yet handed back */
  private held = new Map<string, Branch>();
  /**
   * a tag of its own per run, so two runs cannot take each other's machines.
   * The time alone is not enough: two fleets opened in the same millisecond
   * would share it and sweep each other's work, so four random characters go
   * on the end.
   */
  private runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  /** the id the one machine that ever booted made in memory */
  private bootId?: string;
  /** set once a teardown has begun: no new fork is started after it */
  private closing = false;
  /** a fork in flight, so a teardown can wait for it rather than cut it off */
  private busy: Promise<unknown> = Promise.resolve();
  /** things the cluster refused to take back, reported by closeAll */
  private stranded: string[] = [];
  /** one discard per machine, so two callers cannot race to remove it */
  private discards = new Map<string, Promise<void>>();
  /** the teardown, kept so that calling it twice does the work once */
  private closed?: Promise<{ left: string[] }>;
  /** the disk the root's image was unpacked into, if a root was ever asked for */
  private imageDisk?: any;

  constructor(client: Client, network: any, opts: FleetOptions) {
    this.client = client;
    this.network = network;
    this.opts = opts;
  }

  /** The client underneath, for the few things the search does not wrap. */
  get api(): Client {
    return this.client;
  }

  /**
   * The id the root machine's server made when it booted, read before any
   * fork. Every machine must report this one, so the expected value comes
   * from the root rather than from the first child that answers.
   */
  expectBoot(id: string): void {
    this.bootId = id;
  }

  /** The machines still out, by name. A search that ends clean leaves none. */
  get outstanding(): string[] {
    return [...this.held.keys()];
  }

  static async open(opts: FleetOptions): Promise<Fleet> {
    // reads VIRTAX_API and VIRTAX_API_KEY
    const client = await connect({});
    // A name of its own per run: a network left behind by a crashed run would
    // otherwise collide with this one, or be torn down under it.
    const fleet = new Fleet(client, undefined, opts);
    fleet.network = await client.network.create({ name: `${opts.networkName}-${fleet.runId}` });
    return fleet;
  }

  private waiting() {
    return { signal: AbortSignal.timeout(this.opts.waitMs ?? DEFAULT_WAIT_MS) };
  }

  /**
   * The devices every machine gets. A fork's device list has to line up with
   * its parent's, names included, so this is the one place it is written.
   * The network carries no outbound rules, which matters because a fork does
   * not inherit the parent's.
   */
  private devices(): any[] {
    return [this.client.machine.device.net({ name: "eth0", network: this.network })];
  }

  /** Machine names carry the run tag, so a cleanup cannot touch another run's. */
  private fullName(name: string): string {
    return `${name}-${this.runId}`;
  }

  /** A machine of this name, if the cluster has one. */
  private async byName(name: string): Promise<any | undefined> {
    const machines = await this.client.machine.list();
    return machines.find((m: any) => m.name === name);
  }

  /**
   * The first branch: a fresh machine from an OCI image. Everything after it
   * is a fork of this one, so this is the only machine that ever boots.
   */
  async root(reference: string, name: string): Promise<Branch> {
    if (this.closing) throw new Error("the fleet is being handed back: no new machines");

    const work = this.rooting(reference, name);
    // Tracked like a fork, so a teardown waits for it rather than racing it.
    this.busy = this.busy.then(() => work).catch(() => {});
    return work;
  }

  private async rooting(reference: string, name: string): Promise<Branch> {
    const image = await this.client.image.oci(reference, this.waiting());
    this.imageDisk = image.disk;

    const machine = await this.client.machine.create({
      name: this.fullName(name),
      from: image,
      cpus: this.opts.cpus,
      memory: this.opts.memory,
      command: this.opts.command,
      devices: this.devices(),
    });
    // Held from the moment it exists, not from the moment it runs: a stop
    // between the two would otherwise leave it running and unaccounted for.
    this.stats.machinesStarted += 1;
    const branch = this.hold({ id: this.fullName(name), machine, steps: 0 });

    await this.client.machine.until(branch.machine, "running", this.waiting());
    return branch;
  }

  /**
   * Fork a running branch. The parent is held for an instant and keeps
   * running.
   *
   * The boot disk is copied here rather than left to `image.point`, so that a
   * fork which fails part way can take back the disk and the point it made.
   * Otherwise a failed fork leaves both behind for good.
   */
  async fork(parent: Branch, name: string): Promise<Branch> {
    if (this.closing) throw new Error("the fleet is being handed back: no new forks");

    const work = this.forking(parent, name);
    // A teardown waits on this rather than closing the client under it.
    this.busy = this.busy.then(() => work).catch(() => {});
    return work;
  }

  private async forking(parent: Branch, name: string): Promise<Branch> {
    // Capturing a machine that is still starting is refused. This wait is not
    // part of the fork, so it is outside the clock.
    await this.client.machine.until(parent.machine, "running", this.waiting());

    const began = Date.now();
    let point: any;
    let disk: any;
    let held: Branch | undefined;
    try {
      // The run tag goes last, because the sweep at teardown matches on it.
      point = await this.client.machine.capture(parent.machine, { name: this.fullName(`${name}-pt`) }, { wait: true, ...this.waiting() });
      const captured = Date.now();

      // The point's own frozen copy of the boot disk, never the parent's live
      // one. The parent is running again by now, so its disk has moved on
      // from the memory in the point, and a machine resumed from memory of
      // one moment with files of another can find its files corrupt. The
      // frozen copy is also quicker, having nothing left to settle.
      const frozen = point.disks?.["boot"];
      if (!frozen) throw new Error(`the point of ${parent.id} has no boot disk to copy`);
      disk = await this.client.disk.copy(frozen, { name: this.fullName(`${name}-boot`) }, { wait: true, ...this.waiting() });
      const copied = Date.now();

      // A machine made from a point takes its size, its command and its
      // environment from the point, and refuses to be given them again.
      const machine = await this.client.machine.create({
        name: this.fullName(name),
        from: await this.client.image.point(point, { disk, ...this.waiting() }),
        devices: this.devices(),
      });
      this.stats.machinesStarted += 1;
      held = this.hold({ id: this.fullName(name), machine, disk, steps: parent.steps });
      await this.client.machine.until(machine, "running", this.waiting());

      // The fork ends here: the child is running and usable. The parts are
      // added up only now, so a fork that failed cannot skew the averages.
      const running = Date.now();
      this.stats.captureMs += captured - began;
      this.stats.copyMs += copied - captured;
      this.stats.startMs += running - copied;
      this.stats.forkMs += running - began;
      this.stats.forks += 1;

      // The child has its own disk now, so the point has done its job.
      // Leaving it would pile up a point, and the frozen disks under it, for
      // every branch of a long search.
      await this.forget(point);

      return held;
    } catch (err) {
      this.stats.forksFailed += 1;
      await this.unwind(this.fullName(name), held, disk, point);
      throw err;
    }
  }

  /**
   * Take back what a failed fork made. Whatever cannot be taken back is
   * written down rather than swallowed: on a real cluster it is still running
   * and still being charged for.
   */
  private async unwind(name: string, held: Branch | undefined, disk: any, point: any): Promise<void> {
    // The create may have failed after the machine was made, so look for it
    // by name before giving up on it.
    const machine = held?.machine ?? (await this.byName(name).catch(() => undefined));
    if (machine) {
      try {
        await this.client.machine.stop(machine, { force: true, wait: true, ...this.waiting() });
        await this.client.machine.remove(machine, { disks: "all" });
        this.held.delete(name);
      } catch (err) {
        this.stranded.push(`machine ${name} (${(err as Error).message})`);
      }
    } else if (disk) {
      await this.client.disk.remove(disk).catch((err) => {
        this.stranded.push(`disk ${name}-boot (${(err as Error).message})`);
      });
    }
    if (point) {
      await this.client.point.remove(point).catch((err) => {
        this.stranded.push(`point ${name}-pt (${(err as Error).message})`);
      });
    }
  }

  /** Take a machine into the fleet's keeping, and watch the high-water mark. */
  private hold(branch: Branch): Branch {
    this.held.set(branch.id, branch);
    this.stats.peakMachines = Math.max(this.stats.peakMachines, this.held.size);
    return branch;
  }

  private async forget(point: any): Promise<void> {
    if (!point) return;
    // A point can go while the forks taken from it still run.
    await this.client.point.remove(point).catch(() => {});
  }

  /**
   * Run one step inside a branch and read back what it reports.
   *
   * A fork inherits its parent's state file, so an old answer could pass as a
   * new one if a step exited without writing. The step number goes in with
   * the action and has to come back out, and the file is cleared first.
   */
  async step(branch: Branch, action: string): Promise<unknown> {
    const step = branch.steps + 1;
    const api = this.client.machine;

    await api.fs.remove(branch.machine, "/run/parly/state.json").catch(() => {});
    await api.fs.write(branch.machine, "/run/parly/action.json", JSON.stringify({ action, step }));

    // The step's own timeout decides when a slow action is given up on, so
    // the signal has to outlast it: with the fleet's ordinary wait a step
    // allowed more than 120 seconds would be cancelled before its own limit.
    const stepSeconds = this.opts.stepSeconds ?? 60;
    const ran = await api.exec(branch.machine, ["/opt/parly/step"], {
      timeout: stepSeconds,
      signal: AbortSignal.timeout(Math.max(this.opts.waitMs ?? DEFAULT_WAIT_MS, stepSeconds * 1000 + 10_000)),
    });
    if (ran.code !== 0) {
      const errors = Buffer.from(ran.errors).toString().trim();
      throw new Error(`step failed in ${branch.id}: ${errors || "it reported nothing"}`);
    }

    const text = await api.fs.readText(branch.machine, "/run/parly/state.json");
    let reported: any;
    try {
      reported = JSON.parse(text);
    } catch (err) {
      // Every other failure here names the branch; a half-written or enormous
      // state file should not be the one that does not.
      throw new Error(`step ${step} in ${branch.id} wrote a state file that is not JSON: ${(err as Error).message}`);
    }
    if (reported.step !== step) {
      throw new Error(`step ${step} in ${branch.id} read back step ${reported.step}: the machine did not answer this action`);
    }

    // The proof that a fork carries live memory. The id and the count exist
    // only in the server's memory inside the machine. If a fork were a fresh
    // boot, or the server had restarted, the id would differ and the count
    // would start again. The whole claim of this project rests on these two
    // lines, so they are checked on every step rather than demonstrated once.
    if (reported.bootId === undefined) {
      throw new Error(`${branch.id} reported no boot id: the proof that a fork carries live memory cannot be skipped`);
    }
    this.bootId ??= reported.bootId;
    if (reported.bootId !== this.bootId) {
      throw new Error(`${branch.id} reports boot ${reported.bootId}, not ${this.bootId}: this machine did not carry the root's memory`);
    }
    if (reported.applied !== step) {
      throw new Error(`${branch.id} has applied ${reported.applied} actions at step ${step}: its memory did not come from its parent`);
    }

    branch.steps = step;
    this.stats.steps += 1;
    return reported.state;
  }

  /**
   * A branch that merged into another one is not needed: give the machine
   * back. A running machine cannot be removed, and without disks: "all" its
   * disks outlive it.
   */
  async discard(branch: Branch): Promise<void> {
    // One discard per machine. The search and a teardown can both decide a
    // branch is finished, and two removes of one machine make the second look
    // like a machine left behind.
    const already = this.discards.get(branch.id);
    if (already) return already;

    const work = (async () => {
      // Ended at once: a branch is thrown away, so nothing in it needs a clean
      // shutdown, and asking for one costs up to 10 seconds a machine.
      await this.client.machine.stop(branch.machine, { force: true, wait: true, ...this.waiting() });
      await this.client.machine.remove(branch.machine, { disks: "all" });
      this.held.delete(branch.id);
      this.stats.machinesStopped += 1;
    })();
    this.discards.set(branch.id, work);
    try {
      await work;
    } catch (err) {
      this.discards.delete(branch.id);
      throw err;
    }
  }

  /**
   * Hand back everything this fleet still holds, then the network, then the
   * connection. What could not be given back is reported rather than hidden:
   * a machine left behind keeps the network alive and costs real money on a
   * real cluster.
   */
  async closeAll(): Promise<{ left: string[] }> {
    return (this.closed ??= this.closing_());
  }

  private async closing_(): Promise<{ left: string[] }> {
    // Start nothing new, then let work in flight finish or fail, so that what
    // it made is in the sweep below rather than left behind it.
    this.closing = true;
    await this.busy;

    const left: string[] = [];
    // Things an earlier failure could not take back. The sweep below often
    // takes them back after all, so they are only reported if the sweep
    // itself could not see the cluster.
    const earlier: string[] = [...this.stranded];

    try {
      for (const branch of [...this.held.values()]) {
        try {
          await this.discard(branch);
        } catch (err) {
          earlier.push(`machine ${branch.id} (${(err as Error).message})`);
        }
      }

      // Then sweep by name. A call whose answer was lost can have taken
      // effect anyway, leaving a machine, a disk or a point this fleet never
      // got a handle on. Every name it makes ends in this run's tag, so the
      // sweep cannot touch another run's work.
      left.push(...(await this.sweep()));
      // A sweep that could not even list is no evidence that the earlier
      // failures were cleared up, so those go back on the list.
      if (left.some((one) => one.startsWith("could not list"))) left.push(...earlier);

      if (left.length === 0) {
        await this.client.network.remove(this.network).catch((err) => {
          left.push(`network ${this.network.name} (${(err as Error).message})`);
        });
      } else {
        left.push(`network ${this.network.name} (left, because things still use it)`);
      }
    } finally {
      await this.client.close().catch(() => {});
    }

    return { left };
  }

  /** Remove anything still named for this run. Answers what would not go. */
  private async sweep(): Promise<string[]> {
    const left: string[] = [];
    const mine = (thing: any) => typeof thing?.name === "string" && thing.name.endsWith(`-${this.runId}`);

    const take = async (what: string, list: () => Promise<any[]>, remove: (thing: any) => Promise<unknown>) => {
      let things: any[];
      try {
        things = (await list()).filter(mine);
      } catch (err) {
        left.push(`could not list ${what} to check for leftovers (${(err as Error).message})`);
        return;
      }
      for (const thing of things) {
        try {
          await remove(thing);
        } catch (err) {
          left.push(`${what} ${thing.name} (${(err as Error).message})`);
        }
      }
    };

    // Points first: a point holds frozen disks, which cannot go before it.
    await take("point", () => this.client.point.list(), (p) => this.client.point.remove(p));
    await take("machine", () => this.client.machine.list(), async (m) => {
      await this.client.machine.stop(m, { force: true, wait: true, ...this.waiting() }).catch(() => {});
      await this.client.machine.remove(m, { disks: "all" });
      this.stats.machinesStopped += 1;
    });
    await take("disk", () => this.client.disk.list(), (d) => this.client.disk.remove(d));

    // The image's disk carries no name of ours, so the sweep above cannot see
    // it. The root boots from it, so `disks: "all"` takes it with the root;
    // this only covers the case where the image was unpacked and no machine
    // was ever made from it.
    if (this.imageDisk && this.stats.machinesStarted === 0) {
      await this.client.disk.remove(this.imageDisk).catch(() => {});
    }

    return left;
  }
}
