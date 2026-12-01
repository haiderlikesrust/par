import { Config } from '@remotion/cli/config';

// Applies to `remotion render` and `remotion studio` run from this folder.
Config.setVideoImageFormat('png'); // lossless frames into the encoder: no JPEG blocking in the dark gradients
Config.setCodec('h264');
Config.setCrf(17);
Config.setPixelFormat('yuv420p');
Config.setColorSpace('bt709');
Config.setOverwriteOutput(true);
// The film has no sound; do not write an empty audio track.
Config.setMuted(true);
