import { describe, expect, it } from "vitest";
import {
  fitWithin,
  type ImageTools,
  KEEP_AS_IS_BYTES,
  MAX_IMAGE_SIDE_PX,
  reduceImage,
} from "./image-reduce.js";

const photo = (size: number, name = "IMG_0001.jpg", type = "image/jpeg") =>
  new File([new Uint8Array(size)], name, { type });

function tools(source: { width: number; height: number }, output: { size: number; type?: string } | null) {
  const drawn: Array<{ width: number; height: number }> = [];
  let closed = 0;
  const fake: ImageTools = {
    async decode() {
      return {
        size: source,
        async draw(width, height) {
          drawn.push({ width, height });
          return output === null
            ? null
            : new Blob([new Uint8Array(output.size)], { type: output.type ?? "image/jpeg" });
        },
        close: () => {
          closed += 1;
        },
      };
    },
  };
  return { fake, drawn, closed: () => closed };
}

describe("fitWithin", () => {
  it("Given a picture inside the longest side, Then it keeps its size", () => {
    expect(fitWithin({ width: 800, height: 600 }, MAX_IMAGE_SIDE_PX)).toEqual({ width: 800, height: 600 });
  });

  it("Given a landscape and a portrait over the limit, Then the longest side fits and the proportions stay", () => {
    expect(fitWithin({ width: 4000, height: 3000 }, 2000)).toEqual({ width: 2000, height: 1500 });
    expect(fitWithin({ width: 3000, height: 4000 }, 2000)).toEqual({ width: 1500, height: 2000 });
  });

  it("Given an extreme panorama, Then no side falls to zero", () => {
    expect(fitWithin({ width: 20000, height: 1 }, 2000)).toEqual({ width: 2000, height: 1 });
  });
});

describe("reduceImage", () => {
  it("Given a large camera photo, Then a smaller one goes up with the proportions kept", async () => {
    const { fake, drawn, closed } = tools({ width: 4032, height: 3024 }, { size: 400_000 });
    const reduced = await reduceImage(photo(6_000_000), fake);
    expect(drawn).toEqual([{ width: 2048, height: 1536 }]);
    expect(reduced.size).toBe(400_000);
    expect(reduced.name).toBe("IMG_0001.jpg");
    expect(reduced.type).toBe("image/jpeg");
    expect(closed()).toBe(1);
  });

  it("Given a small picture inside the limit, Then it goes up as it is", async () => {
    const original = photo(KEEP_AS_IS_BYTES);
    const { fake, drawn } = tools({ width: 1000, height: 800 }, { size: 10 });
    expect(await reduceImage(original, fake)).toBe(original);
    expect(drawn).toEqual([]);
  });

  it("Given a PNG, Then it stays a PNG and keeps its name", async () => {
    const { fake } = tools({ width: 5000, height: 5000 }, { size: 500_000, type: "image/png" });
    const reduced = await reduceImage(photo(9_000_000, "captura.png", "image/png"), fake);
    expect(reduced.type).toBe("image/png");
    expect(reduced.name).toBe("captura.png");
  });

  it("Given a reduction that is not smaller, Then the original goes up", async () => {
    const original = photo(2_000_000);
    const { fake } = tools({ width: 1500, height: 1000 }, { size: 3_000_000 });
    expect(await reduceImage(original, fake)).toBe(original);
  });

  it("Given a picture that fails to decode, or a canvas that gives nothing, Then the original goes up", async () => {
    const original = photo(6_000_000);
    const broken: ImageTools = {
      decode: () => Promise.reject(new Error("not an image")),
    };
    expect(await reduceImage(original, broken)).toBe(original);
    expect(await reduceImage(original, tools({ width: 4000, height: 3000 }, null).fake)).toBe(original);
  });

  it("Given a GIF or a document, Then it is never redrawn", async () => {
    const gif = photo(9_000_000, "movimento.gif", "image/gif");
    const pdf = photo(9_000_000, "a.pdf", "application/pdf");
    const { fake, drawn } = tools({ width: 4000, height: 3000 }, { size: 10 });
    expect(await reduceImage(gif, fake)).toBe(gif);
    expect(await reduceImage(pdf, fake)).toBe(pdf);
    expect(drawn).toEqual([]);
  });
});
