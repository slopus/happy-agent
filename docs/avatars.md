# Avatars

How to make a picture for a bot, a person, a node, a Surface or a plugin icon: anything
Happy shows in an avatar's place. Make it once, well, and it reads at every size and in every
shape the apps give it.

## The rules

- **A square, 1024 × 1024 pixels.** A PNG, JPEG or WebP. Never a portrait or landscape image:
  the apps crop to the centre square and you lose what was outside it. Happy Agent stores
  pictures as WebP no larger than 256 pixels a side (`set_bot_avatar` takes a file in your
  folder, up to 8 MiB), which a 1024-pixel source scales down to cleanly.
- **Fill the whole square.** Paint the background edge to edge, opaque, to every corner. No
  white or transparent margin and no empty border: in a small avatar a margin is a thin ring
  of nothing that makes the picture look shrunken and off centre. The background fills the
  square; only the subject sits inward.
- **Do not assume a shape.** Never draw the circle, the rounded corners, a frame, a border, a
  drop shadow or a cut-out on a transparent background yourself. The app cuts the shape; one
  you painted in ends up inside another, as a circle in a rounded square or a square in a
  circle. Give it a full square and let it cut.
- **Keep the subject in the safe zone**, the circle 80% of the side across, centred. Anything
  outside it may be cut away by a circle.
- **Keep the bottom-right corner quiet.** A person's avatar carries an online dot there.

## Where it shows

The same picture shows small and big:

- **Small**, in the desktop app's lists, sidebar, messages and mentions: a box of 20, 28, 36 or
  44 pixels. Fine detail, thin lines and text disappear here. Make the subject one bold, simple
  shape with strong contrast against its background.
- **Big**, on a profile page, in settings and on a phone: there the picture fills a much larger
  box, so give it the full 1024 pixels, not a small image scaled up.

And in different shapes:

- **A rounded square** for agents and bots in the desktop app, with corners of about a quarter
  of the side.
- **A circle** for people, and for anything some other client chooses to draw round.

Other clients and later versions may pick another shape or corner. A picture that fills its
square with the subject in the safe zone looks right in all of them.

## Check it with the grid

[avatars/grid.png](avatars/grid.png) is a 1024 × 1024 transparent PNG of bold pink guides, made
to be laid over your picture:

- the **square's edge**: your background must reach it on every side;
- the **circle** a round avatar shows, and the **rounded square** an agent's shows;
- the **dashed circle**: the safe zone, where the subject belongs;
- the **dashed corner circle**, bottom right: where an online dot may sit;
- the **centre lines** and **thirds**, lighter, for centring and balance.

Copy it beside your picture, lay it over the picture (`magick avatar.png grid.png -composite
check.png` with ImageMagick, or any image library), and look at `check.png`. Fix what crosses a
line it should not, then check again. Also look at the picture scaled down to 28 pixels: if you
cannot tell what it is, simplify it.

The grid is for checking only. Never upload a picture with the grid on it.

### The grid in pixels

Enough to draw it again exactly, at 1024 × 1024. Coordinates are in pixels from the top-left
corner, x to the right and y down; the centre is (512, 512). Every guide is the one pink,
`#FF1F8E` (255, 31, 142); everywhere else the image is fully transparent (alpha 0).

| #   | Guide          | Geometry                                                                                                                                                                                 | Opacity         |
| --- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | Edge           | A band 12 px wide inside each side: x < 12, x ≥ 1012, y < 12 or y ≥ 1012.                                                                                                                | 100%            |
| 2   | Circle         | Centre (512, 512), a ring from radius 502 to 512, 10 px wide, touching the edges.                                                                                                        | 100%            |
| 3   | Rounded square | The canvas outline, 1024 px square with corners of radius 256, drawn as a ring 8 px wide on its inside.                                                                                  | 100%            |
| 4   | Safe zone      | Centre (512, 512), a ring from radius 406 to 414 (820 px across, 80% of the side). Dashed: 16 px on, 10 px off, measured along radius 410, starting at 3 o'clock and running clockwise.  | 100%            |
| 5   | Online dot     | Centre (912, 912), a ring from radius 109 to 115 (224 px across, touching the right and bottom edges). Dashed: 16 px on, 11 px off, measured along radius 112, from 3 o'clock clockwise. | 100%            |
| 6   | Centre lines   | x from 510 to 514 and y from 510 to 514, each 4 px wide, edge to edge.                                                                                                                   | 60% (alpha 153) |
| 7   | Thirds         | x = 341.3 and x = 682.7, y = 341.3 and y = 682.7, each 3 px wide, edge to edge. Dashed: 14 px on, 10 px off, from the top or left edge.                                                  | 45% (alpha 115) |

Where guides overlap, the first in the table wins. The edges are smoothed by sampling each
pixel 4 × 4 times and averaging the opacity of the samples.

## Generating one

When you generate the picture, ask for what the rules say: a square image, the background
filling the whole frame edge to edge, one bold subject centred with room around it, no border,
no frame, no rounded corners, no circle mask, no text. Then check the result with the grid
before you set it.
