// === frame.js ===
// One queue for work that may be spread over frames, as a game engine loads a level while the
// game runs: a deadline in every frame, and the most needed first. Each part of the app used to
// keep its own time, and two of them in one frame made it late.
//
//   rank 0 - the page somebody is waiting for
//   rank 1 - what brings that page to life
//   rank 2 - all else: waits while something flies or the page scrolls
// While something flies there is room for one step a frame, until it has nearly stopped (Dive.calm).
// globals: Frame (add, busy)

const Frame = (() => {
    const WORK = 8, UNTIL = 12;     // ms: the most in one go, and how far into a frame it may run, at 60Hz
    const jobs = [];
    let raf = 0;

    // Steps of one job stay in order. Not `alive` any more: the rest of it is dropped.
    function add(steps, { rank = 2, alive = () => true } = {}) {
        if (!steps.length) return;
        const at = jobs.findIndex((j) => j.rank > rank);
        jobs.splice(at < 0 ? jobs.length : at, 0, { steps: [...steps], rank, alive });
        if (!raf) raf = requestAnimationFrame(run);
    }
    function run(t) {
        raf = 0;
        const t0 = performance.now(), flying = glassMovers.size > 0 && !Dive.calm;
        const room = frameMs() / (1000 / 60);       // a frame is 7ms at 144Hz: eight of work made every one late
        const wait = glassMovers.size > 0 || pageMoves();
        do {
            while (jobs.length && !jobs[0].alive()) jobs.shift();
            const job = jobs[0];
            if (!job || (job.rank > 1 && wait)) break;
            const step = job.steps.shift();
            if (!job.steps.length) jobs.shift();
            Watch.note('step ' + (step.name || step.toString().replace(/\s+/g, ' ').slice(0, 60)));
            try { step(); } catch (e) { console.error(e); }
        } while (!flying && performance.now() < Math.min(t0 + WORK * room, t + UNTIL * room));
        if (jobs.length && !raf) raf = requestAnimationFrame(run);
    }
    return { add, get busy() { return jobs.some((j) => j.rank < 2 && j.alive()); } };
})();
