/** Unix seconds, matching Bot API timestamps. Tests replace `clock.now`. */
export const clock = {
  now() {
    return Math.floor(Date.now() / 1000);
  },
};
