// boxOrigins.ts — label origins of the call-box detectors (boxes around calls, no species)

export const BIRDBOX_ORIGIN = 'BirdBox';
export const CALL_DETECTOR_ORIGIN = 'Call detector';

const BOX_ORIGINS: readonly string[] = [BIRDBOX_ORIGIN, CALL_DETECTOR_ORIGIN];
export const isBoxOrigin = (origin: unknown): boolean => BOX_ORIGINS.includes(origin as string);
