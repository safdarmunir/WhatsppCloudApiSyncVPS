/**
 * opus-recorder ships no TypeScript types — this covers only the surface
 * this app actually uses (see use-voice-recorder.ts).
 */
declare module 'opus-recorder' {
  export interface RecorderConfig {
    encoderPath?: string;
    numberOfChannels?: number;
    [key: string]: unknown;
  }

  export default class Recorder {
    public constructor(config?: RecorderConfig);
    public static isRecordingSupported(): boolean;
    public start(): Promise<void>;
    public stop(): void;
    public close(): void;
    public ondataavailable: (arrayBuffer: ArrayBuffer) => void;
    public onstart: () => void;
    public onstop: () => void;
    public onpause: () => void;
    public onresume: () => void;
  }
}
