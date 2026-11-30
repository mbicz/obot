/**
 * The user stories the eval matrix is anchored to.
 *
 * A story is a journey a person takes through the product, not an endpoint.
 * `app/test/stories.test.ts` runs every one of them deterministically against a
 * real server process (inference stub or fake runtime, no network), and
 * `app/eval/matrix.ts` names the story that proves each model-behaviour
 * scenario. `app/test/matrix.test.ts` fails when the two drift apart.
 */
export interface Story {
  id: string;
  title: string;
  /** Requirement ids the story exercises, for the contract trail. */
  reqs: string[];
  /** Walkthrough this story follows, when it has one. */
  walkthrough?: string;
}

export const STORIES: Story[] = [
  {
    id: "first-conversation",
    title: "A new owner opens the workspace and the room answers",
    reqs: ["IDN-3", "HUM-1", "HUM-3", "CTX-1"],
    walkthrough: "W3",
  },
  {
    id: "event-becomes-work",
    title: "A signed repo event becomes a task for the subscribed bot",
    reqs: ["RTE-1", "RTE-2", "CTX-2"],
    walkthrough: "W3",
  },
  {
    id: "scheduled-check",
    title: "A scheduled check fires, runs and reports its disposition once",
    reqs: ["TRG-1", "TRG-4", "EXE-2"],
    walkthrough: "W1",
  },
  {
    id: "template-with-a-gate",
    title: "A template ships work behind an owner approval",
    reqs: ["WRK-6", "HUM-2", "AUT-1"],
    walkthrough: "W2",
  },
  {
    id: "saved-view-and-policy",
    title: "The owner saves a view and a policy to shape the workspace",
    reqs: ["IDN-6", "HUM-7", "RTE-4"],
    walkthrough: "W1",
  },
];

export const STORY_IDS = STORIES.map((story) => story.id);
