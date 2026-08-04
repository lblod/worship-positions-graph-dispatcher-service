export class ProcessingQueue {
  constructor(name = 'Default', config = {}) {
    this.name = name;
    this.queue = [];
    this.subjects = new Set(); // Mirrors this.queue's subjects for O(1) hasJobForSubject lookups
    this.executing = false; //To avoid subtle race conditions TODO: is this required?
    this.run();
    this.readyToRun = false;
    this.config = config;
  }

  async run() {
    if (await this.checkReadyToRun()) {
      if (this.queue.length > 0 && !this.executing) {
        const job = this.queue.shift();
        this.subjects.delete(job.subject);
        const remaining = this.queue.length;
        try {
          this.executing = true;
          console.log(`${this.name}: Processing job for subject <${job.subject}>. Remaining in queue: ${remaining}.`);
          const startedAt = Date.now();
          await job.task();
          console.log(`${this.name}: Done with subject <${job.subject}> in ${Date.now() - startedAt}ms. Remaining in queue: ${this.queue.length}.`);
        }
        catch (error) {
          await job.onError(error);
        }
        finally {
          this.executing = false;
          this.run();
        }
      }
      else {
        setTimeout(() => { this.run(); }, (process.env.QUEUE_POLL_INTERVAL || 100));
      }
    }
    else {
      console.log(`${this.name}: Not yet ready to execute tasks (${this.queue.length}), waiting ...`);
      setTimeout(() => { this.run(); }, (process.env.INITIAL_SYNC_POLL_INTERVAL || 10000));
    }
  }

  async checkReadyToRun() {
    if (this.readyToRun) {
      return true
    } else {
      if (this.config && this.config.prerequisite) {
        console.log(`${this.name}: Checking prerequisite`);
        this.readyToRun = await this.config.prerequisite.ready();
      } else {
        console.log(`${this.name}: No prerequisite, ready to run`);
        this.readyToRun = true;
      }
      return this.readyToRun;
    }
  }

  addJob(subject, origin, onError = async (error) => { console.error(`${this.name}: Error while processing task`, error); }) {
    this.queue.push({
      subject,
      task: origin,
      onError: onError
    });
    this.subjects.add(subject);
  }

  hasJobForSubject(subject) {
    return this.subjects.has(subject);
  }

  size() {
    return this.queue.length;
  }

  get length() {
    return this.queue.length;
  }
}

/**
 * Distributes and schedules a job among a pool of queues, selecting the queue with the fewest tasks.
 * @param {ProcessingQueue[]} queuePool - The pool of ProcessingQueue instances to choose from.
 * @param {string} subject - The subject URI for the job.
 * @param {Function} job - The job to be added to the smallest queue.
 */
export function distributeAndSchedule(queuePool, subject, job) {
  const smallestQueue = queuePool.reduce((smallestQueueSoFar, currentQueue) => {
    if (currentQueue.length < smallestQueueSoFar.length) {
      return currentQueue;
    }
    return smallestQueueSoFar;
  }, queuePool[0]);

  smallestQueue.addJob(subject, job);
}
