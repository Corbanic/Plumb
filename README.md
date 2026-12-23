# Plumb.

A ground station and flight computer for a model rocket that steers by tilting its motor (thrust vector control). It tracks the rocket live, compares each flight with a prediction made beforehand, and trains the steering gains in simulation.

![Tracking a simulated flight](docs/track.png)

> **Status:** tested in simulation only. It has not yet flown or run on real hardware.

## What it does

- **Track:** a live 3D rocket that leans, steers and climbs with the data, beside its height, speed, load and flight phase, over USB or a serial radio. Damaged rows are caught by a checksum.
- **Analyze:** every flight is saved and measured. Overlay a prediction or another flight to see the difference in percent.
- **Train:** searches for the gains that keep simulated flights upright, through gusts, a crooked motor and sensor noise, then sends them to the board.
- **Customize:** give the 3D rocket your own shape, colors and name, and choose whether simulated flights have motor steering and a parachute.
- **Flight computer:** 100 Hz control, quaternion orientation that stays right while the rocket rolls, and SD card logging that never interrupts steering.

![Comparing a flight with its prediction](docs/analyze.png)

## Get it

- **Windows:** download the zip from Releases, extract it and open `Plumb.exe`. Windows may warn that it doesn't recognize the app, because it isn't signed.
- **Any computer:** open `index.html` in Chrome, Edge or Brave.
- **No rocket?** Press **Simulate a flight**.

Flights stay on your computer. Export the ones you care about as CSV.

The gear opens the settings: baud rate, metric or US units, time of day, simulation speed, and a plain high-contrast screen for direct sunlight. The motor's swivel is drawn at twice its real angle unless you change it there. The numbers are always the real ones.

To build the Windows app yourself, install the .NET SDK and run `dotnet build windows/Plumb.csproj -c Release -o windows/dist`.

## How it works

```mermaid
graph LR
    S[Motion and pressure sensors] --> F[Flight computer]
    F -->|100 times a second| M[Motor mount servos]
    F -->|after the burn| C[SD card]
    F -->|USB or radio, 20 rows a second| P[Plumb]
    P -->|trained gains| F
    C -->|CSV import| P
```

| Path | What is in it |
|---|---|
| `core.js` | Flight math: event detection, prediction, learning and training |
| `app.js`, `index.html` | The interface |
| `scene.js` | The launch site and the 3D rocket, drawn with WebGL and no library |
| `firmware/plumb` | The flight computer sketch |
| `firmware/sim` | Flies that sketch on a computer with pretend hardware |
| `windows` | The Windows app, a small window around the same files |

## Set up the board

1. Use a Teensy 4.1 if you want flights logged on board. An Uno or Nano works too, but has too little memory to log. Wire the MPU6050 and BMP280 to SDA and SCL (18 and 19 on the Teensy, A4 and A5 on the Uno), pitch servo to pin 9, yaw servo to pin 10. Power the servos from their own 5 V supply and join the grounds. Teensy pins are 3.3 V only: run the sensors from its 3.3 V pin, and never connect 5 V to a signal pin.
2. Point the MPU6050's X arrow at the nose.
3. In the Arduino IDE, install the **Adafruit BMP280** library and upload `firmware/plumb/plumb.ino`.
4. Set the servo centers and ratios at the top of the sketch.
5. Keep the rocket still for a few seconds after power-up while it measures gyro drift.

## On-board logging (Teensy 4.1)

1. Put a FAT32 microSD card in the Teensy's slot before you power it up.
2. Connect, and check that the top right of Plumb says **SD card ready** with the name of the next log. It can take 5 seconds to appear.
3. After landing, wait 10 seconds before you switch the rocket off, so the log closes.
4. Put the card in your computer and use **Analyze > Import CSV**.

Each launch gets its own file, 50 rows a second, starting 2 seconds before liftoff. The burn is held in memory and written when the motor is out, because a card write can freeze the steering for a moment. If the board loses power during the burn, that log is lost.

## Check the steering direction, with no motor installed

Do this for pitch, then yaw. If a direction is backwards, the board will tip the rocket over instead of correcting it.

1. Lean the rocket until the reading in Track is positive. Remember which side it leaned to.
2. Stand it up and press **Test motor mount** in Train. The nozzle exit should swing toward that same side.
3. If it swings the other way, make that axis's `RATIO` negative.

## Train

1. Enter your motor and rocket figures, or pick a real flight to learn from.
2. Press **Train**, then **Send gains to board**. The board saves them and only accepts them on the pad.

Until you send gains, they are all zero and the motor stays straight.

## Other flight computers

Any board works if it prints one line per reading, starting with a header. `t` (milliseconds) and `alt` (metres) are required.

```
t,alt,acc,pitch,yaw,gimbal_p,gimbal_y
```

A row may end in `*` and a checksum: the XOR of every character before the `*`, as two hex digits. Once a board sends one, Plumb drops any row without it.

Lines starting with `#` are shown as messages. Plumb sends `G,kp,ki,kd` to set the gains and `T` to test the mount, both with a checksum.

A USB cable only reaches the pad. Tracking in the air needs a serial radio pair, one on the board's TX and RX pins and one on the computer. On a Teensy, also change `LINK` at the top of the sketch to `Serial1` and use pins 0 and 1.

## Tests

- **App:** open `test.html` in the browser. It flies mock rockets with known answers and checks the metrics, prediction, checksum and training.
- **Sketch:** `firmware/sim/sim.cpp` flies the real sketch through launches, a rolling rocket, reversed steering, a dead sensor and a lost SD card. Its first lines say how to run it.

GitHub runs both on every push, and compiles the sketch for the Teensy and the Uno.

## Known limits

- The steering model covers one axis at a time and assumes the same balance for the whole burn.
- Predictions use average thrust, a fixed drag coefficient and no wind.
- Height comes from air pressure, which is unreliable near the speed of sound.
- If the board loses power during the burn, that log is lost.

## Safety

Test the motor mount with no motor installed, follow your country's model rocket rules, and fly with an experienced club. Plumb does not control parachutes, so the rocket needs its own proven recovery system.

Released under the [MIT License](LICENSE).
