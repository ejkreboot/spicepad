import { NgspiceLibraryClient } from './ngspice-client.js';

export class SimulationRuntimeManager {
    constructor() {
        this.client = new NgspiceLibraryClient({
            workerUrl: '/ngspice-worker.js',
            assetBaseUrl: '/'
        });
        this._running = false;
    }

    async runJob(job, callbacks = {}) {
        if (this._running) {
            throw new Error('A simulation is already running.');
        }
        this._running = true;
        try {
            const result = await this.client.run(job.netlist, {
                onProgress: (data) => {
                    callbacks.onProgress?.({
                        lifecycle: 'running',
                        mode: Number.isFinite(data.progress) ? 'determinate' : 'indeterminate',
                        progress: data.progress,
                        currentTime: data.currentTime,
                        finalTime: data.finalTime
                    });
                },
                onStdout: (line) => callbacks.onStdout?.(line),
                onStderr: (line) => callbacks.onStderr?.(line),
                onStatus: (message) => {
                    callbacks.onStatus?.({
                        lifecycle: 'running',
                        message: message || 'Running simulation...'
                    });
                }
            });

            const success = result.exitCode === 0 && result.analyses.length > 0;
            return {
                analyses: result.analyses,
                stdout: result.stdout,
                stderr: result.stderr,
                success,
                failureMessage: success ? null : 'Simulation produced no usable results.',
                finalTime: result.finalTime,
                progress: result.progress,
                cancelled: false
            };
        } finally {
            this._running = false;
        }
    }

    /**
     * Abort the active run, if any. ngspice runs synchronously inside the worker,
     * so the only way to stop it is to terminate the worker; the client starts a
     * new one on the next run. The pending runJob() rejects with `cancelled` set.
     */
    async cancel() {
        if (!this._running) return;
        const error = new Error('Simulation cancelled.');
        error.cancelled = true;
        this.client.dispose(error);
    }

    dispose() {
        this.client.dispose();
    }
}
