import { IMAGE_MEDIA, imageInfo, imageTokens, MODEL_IMAGE_BYTES, MODEL_IMAGE_COUNT, MODEL_IMAGE_SIDE, MODEL_IMAGE_TOTAL_BYTES, MODEL_IMAGE_WINDOW_SHARE, withoutMetadata } from "@brain/contracts/images";

/**
 * Which of the pictures people gave a goal a model is sent as pictures (docs/model.md, "Images and scanned pages"). A picture reaches a model as a
 * picture only when the model declares that it accepts images and the engine can carry them; every other picture is named to the agent as one it
 * cannot see, with the reason, and is read as text with `doc.extract`. What is sent is a copy without the metadata of its file.
 */

/** How the pictures of a goal reach this attempt's agent: as pictures, or as words for the reason named. */
export type ImageDelivery = "pictures" | "model-does-not-say" | "engine-cannot";

/** The decision table: the model must say it accepts images, and then the engine must carry them. */
export function imageDelivery(modelAccepts: boolean, engineCarries: boolean): ImageDelivery {
  if (!modelAccepts) return "model-does-not-say";
  return engineCarries ? "pictures" : "engine-cannot";
}

export interface ImageIn { readonly name: string; readonly digest: string; readonly bytes: Uint8Array }
interface ImageSent { readonly name: string; readonly digest: string; readonly mediaType: string; readonly bytes: Uint8Array }
export interface ImagesChosen { readonly sent: readonly ImageSent[]; /** The reason, by the digest, that a picture is not sent as one. */ readonly kept: ReadonlyMap<string, string> }

const WHY: Readonly<Record<Exclude<ImageDelivery, "pictures">, string>> = {
  "model-does-not-say": "its model is not declared to accept images",
  "engine-cannot": "its engine cannot carry images",
};
const megabytes = (bytes: number): string => `${bytes / (1024 * 1024)} MB`;

/** The pictures to send and, for each other, why not. `window` is the model's context window in tokens. */
export function chooseImages(images: readonly ImageIn[], how: ImageDelivery, window: number): ImagesChosen {
  const kept = new Map<string, string>();
  if (how !== "pictures") { for (const image of images) kept.set(image.digest, WHY[how]); return { sent: [], kept }; }
  const sent: ImageSent[] = [];
  let total = 0;
  let tokens = 0;
  const seen = new Set<string>();
  for (const image of images) {
    if (seen.has(image.digest)) continue;
    seen.add(image.digest);
    const info = imageInfo(image.bytes);
    const copy = info ? withoutMetadata(image.bytes) : undefined;
    const cost = info ? imageTokens(info.width, info.height) : 0;
    const why = !info || !copy ? "its picture could not be read"
      : Math.max(info.width, info.height) > MODEL_IMAGE_SIDE ? `it is more than ${MODEL_IMAGE_SIDE} pixels on a side`
      : copy.length > MODEL_IMAGE_BYTES ? `it is larger than ${megabytes(MODEL_IMAGE_BYTES)}`
      : sent.length >= MODEL_IMAGE_COUNT ? `only ${MODEL_IMAGE_COUNT} images are sent to a model`
      : total + copy.length > MODEL_IMAGE_TOTAL_BYTES ? `the images together would pass ${megabytes(MODEL_IMAGE_TOTAL_BYTES)}`
      : tokens + cost > window * MODEL_IMAGE_WINDOW_SHARE ? "the model's window could not hold it beside the others"
      : undefined;
    if (why || !info || !copy) { kept.set(image.digest, why ?? "its picture could not be read"); continue; }
    total += copy.length;
    tokens += cost;
    sent.push({ name: image.name, digest: image.digest, mediaType: IMAGE_MEDIA[info.type], bytes: copy });
  }
  return { sent, kept };
}
