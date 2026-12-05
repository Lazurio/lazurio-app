// What the app tells a person about a permission it refuses a page (decision 0248: every
// permission is refused, Hardening.ts): a page that asked for the microphone gets an icon at its
// tab, whose bubble says that Lazurio App gave it none (variant B, prototypes-lazurio#179).

// Whether a refused request asked for the microphone: Electron's "media" with audio, alone or with
// video. A request for the camera alone, or for anything else, is not about the microphone. The
// details are Electron's, read without trusting their shape.
export const asksForMicrophone = (permission: string, details: object): boolean =>
  permission === "media" &&
  "mediaTypes" in details &&
  Array.isArray(details.mediaTypes) &&
  details.mediaTypes.includes("audio");
