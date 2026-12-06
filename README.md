# Lockstep

![Lockstep homepage](docs/homepage.png)

## Inspiration

Our friend Loc had to learn how to walk on a prosthetic leg after fighting cancer a few years ago. We created Lockstep to help people like him!

Learning to walk on a prosthetic is a long, arduous process. It takes many repetitive clinic visits, where trained physical therapists scrutinize your walking and coach you to make steady improvements. We created Lockstep, an app that uses computer vision, 3D simulations, and a helpful assistant named Sockie to get the same coaching at home, so you don't have to wait for the next clinic visit.

## How we used Mastra

We created four Mastra agents throughout Lockstep:

1. Gesture detection (thumbs-up) to start walking/coaching sessions
2. Sockie's analysis and walkthrough of uploaded videos
3. Sockie's live replay analysis
4. Debriefs and 3D simulation analysis/visualization control for Sockie

## How we used SpaceXSI

We used Cursor/Grok Build throughout development of this app, and created a GrokBot that does nightly end-to-end tests on our project to ensure accurate recommendations across longevity of a single user. Basically we wanted to make sure that as users grow/change over time, Sockie's recommendations and training plans grow/change with them, and GrokBot is the perfect way to test that!

## How we used Tiger Data

We store all our walk coaching session data in Tiger Data for analysis. That includes all the poses detected by our computer vision model, the simulation data, the analysis done by Sockie, and the final training plan!

## How we used Gemini

We use Gemini as the brain of Sockie. It's the model layer of the four Mastra agents we implemented. Gemini 3.8 Flash powers plenty of multimodal stuff, including Sockie's on-the-fly responses, live analysis of pose and simulation data, image processing, video upload analysis, and more!

## How we used ElevenLabs

ElevenLabs is Sockie's voice! We were able to create a custom voice on ElevenLabs, chosen to sound encouraging, friendly, and conversational. Further, we used ElevenLabs's new v3 Conversational to get a nice, realistic voice that sounds much less robotic than many AI voices out there.

## How we used DigitalOcean

The app is deployed on a DigitalOcean droplet!

---

## What it does

There's two main features: a live walking session + debrief, and uploaded walking video analysis. The live session involves setting up two cameras pointing at the walking area at perpendicular angles. This allows our computer vision (CV) model to do pose detection from both angles at once and get an accurate position of the user's legs at all points in time. This then allows us to create a live 3D simulation of the user's legs, which aids in gait analysis and stuff that Sockie does during the debrief.

Sockie is a cute little friendly coach agent that hops around and points out feedback good+bad about your walking, as you do it. Then, Sockie suggests areas of improvement and training plans to hit your walking goals.

## How we built it

Loc came up with the amazing idea!

Architected+designed everything on a whiteboard and built with the help of Cursor/Grok Build and Claude.

## Challenges we ran into

Training your own computer vision model for pose detection that works regardless of what angle you're standing or what you look like or what clothes you're wearing or when other people walk into frame or anything else like that

it ended up working though thanks Thomas!

## Accomplishments that we're proud of

(this is Anton speaking) Sockie's little animations were really fun to build into the app, it made the whole thing feel really cozy and friendly!

## What we learned

AI agents can have more unique UX than just chat interfaces! Sockie is my favorite agent ever

## What's next for Lockstep

![cat](https://i.pinimg.com/originals/0d/76/23/0d7623526d39e7710d8c965a1715f8b4.gif)
