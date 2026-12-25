/** What an avatar.json says, for tests: three openings by three lip shapes. */
export const avatarMeta = () => ({
  format: "picture-avatar",
  version: 1,
  picture: { file: "picture.webp", size: [1024, 1024] },
  head: [246, 44, 773, 772],
  feather: 16,
  mouth: { file: "mouth.webp", box: [341, 391, 691, 732], columns: 3, rows: 3, open: [0, 0.4, 1], colour: [-1, 0, 1] },
  eyes: { file: "eyes.webp", box: [345, 310, 681, 439], columns: 3, closed: [0, 0.5, 1] },
  flows: { file: "flows.bin", box: [99, 0, 925, 791], step: 4, size: [207, 198], names: ["yaw-", "yaw+", "pitch+", "pitch-", "roll+", "roll-", "brow"] },
  cutout: { picture: "cutout.webp", mouth: "cutout-mouth.webp", eyes: "cutout-eyes.webp" },
});
