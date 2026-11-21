// What Competitive Companion sends for Codeforces 954G: the example in its
// README (https://github.com/jmerle/competitive-companion#the-format).
export const castleDefense = {
  name: "G. Castle Defense",
  group: "Codeforces - Educational Codeforces Round 40 (Rated for Div. 2)",
  url: "https://codeforces.com/problemset/problem/954/G",
  interactive: false,
  memoryLimit: 256,
  timeLimit: 1500,
  tests: [
    { input: "5 0 6\n5 4 3 4 9\n", output: "5\n" },
    { input: "4 2 0\n1 2 3 4\n", output: "6\n" },
    { input: "5 1 1\n2 1 2 1 2\n", output: "3\n" },
  ],
  testType: "single",
  input: { type: "stdin" },
  output: { type: "stdout" },
  languages: { java: { mainClass: "Main", taskClass: "GCastleDefense" } },
  batch: { id: "123e67c8-03c6-44a4-a3f9-5918533f9fb2", size: 1 },
};
