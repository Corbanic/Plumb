// Plumb flight computer: holds a thrust-vectored rocket vertical and reports 20 times a second.
// Parts: Teensy 4.1 (logs to its SD card), or an Uno or Nano (no logging), MPU6050 and BMP280 on I2C, two servos.
// Library: Adafruit BMP280.
// Mount the MPU6050 with its X arrow pointing at the nose. Keep the rocket still at power-up.
#include <Wire.h>
#include <Servo.h>
#include <EEPROM.h>
#include <Adafruit_BMP280.h>
#ifdef ARDUINO_TEENSY41  // has a card slot, and memory for a whole burn
#define LOGGING
#include <SD.h>
#endif

#define LINK Serial  // USB. For a radio on a Teensy use Serial1. An Uno shares Serial with pins 0 and 1

// ---- Set these for your rocket, then check them with "Test motor mount" in the app
const byte PITCH_PIN = 9, YAW_PIN = 10;
const float PITCH_CENTER = 90, YAW_CENTER = 90;  // servo angle with the motor straight
const float PITCH_RATIO = 1, YAW_RATIO = 1;      // servo degrees per motor degree, negative to reverse
const float GIMBAL_MAX = 5;                      // degrees, keep equal to GIMBAL_LIMIT in core.js

const byte IMU = 0x68;
const float DEG = 57.29578;
enum State { PAD, BOOST, COAST } state = PAD;
struct Gains { uint16_t mark; float kp, ki, kd; } gains;  // all zero until trained, so the motor stays straight
const uint16_t MARK = 0x504C;
struct Row { unsigned long t; float alt, acc, pitch, yaw, gimbalP, gimbalY; };

Adafruit_BMP280 bmp;
Servo pitchServo, yawServo;
float ax, ay, az, gx, gy, gz, gxBias = 0, gyBias = 0, gzBias = 0;  // m/s² and deg/s
float q[4] = { 1, 0, 0, 0 };  // which way the rocket points, as a quaternion
float upX = 1, upY = 0, upZ = 0;  // the direction of up, as seen from the rocket
float pitch = 0, yaw = 0, pitchSum = 0, yawSum = 0, gimbalP = 0, gimbalY = 0;
float alt = 0, quietAlt = 0;
unsigned long lastLoop, lastSend, quietSince, testAt = 0;
byte count = 0, missed = 0, tick = 0;

bool readMpu() {
  Wire.beginTransmission(IMU); Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(IMU, (byte)14) != 14) return false;
  int16_t v[7];
  for (byte i = 0; i < 7; i++) { byte hi = Wire.read(); v[i] = (int16_t)(hi << 8 | Wire.read()); }
  ax = v[0] / 2048.0 * 9.81; ay = v[1] / 2048.0 * 9.81; az = v[2] / 2048.0 * 9.81;  // ±16 g
  gx = v[4] / 32.8 - gxBias; gy = v[5] / 32.8 - gyBias; gz = v[6] / 32.8 - gzBias;                              // ±1000 deg/s
  return true;
}
void setMpu(byte reg, byte value) { Wire.beginTransmission(IMU); Wire.write(reg); Wire.write(value); Wire.endTransmission(); }

void halt(const __FlashStringHelper *why) { for (;;) { LINK.println(why); delay(1000); } }

void moveMotor(float p, float y) {
  gimbalP = p; gimbalY = y;
  pitchServo.writeMicroseconds(1500 + (PITCH_CENTER - 90 + p * PITCH_RATIO) * 10.3);
  yawServo.writeMicroseconds(1500 + (YAW_CENTER - 90 + y * YAW_RATIO) * 10.3);
}

// Same controller as simulate() in core.js. Change both together.
float control(float angle, float rate, float &sum, float dt) {
  float raw = -(gains.kp * angle + gains.ki * sum + gains.kd * rate);
  float out = constrain(raw, -GIMBAL_MAX, GIMBAL_MAX);
  if (raw == out) sum += angle * dt;
  return out;
}

// ---- Orientation. A quaternion keeps pitch and yaw right while the rocket rolls, which adding up each axis does not.
void readLean() {
  float n = sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  for (byte i = 0; i < 4; i++) q[i] /= n;
  upX = 1 - 2 * (q[2] * q[2] + q[3] * q[3]);
  upY = 2 * (q[1] * q[2] - q[0] * q[3]);
  upZ = 2 * (q[1] * q[3] + q[0] * q[2]);
  pitch = atan2(upZ, upX) * DEG; yaw = atan2(-upY, upX) * DEG;
}

void startLean() {  // the smallest turn that explains what the accelerometer feels on the pad
  float g = sqrt(ax * ax + ay * ay + az * az);
  q[0] = max(1 + ax / g, 0.01); q[1] = 0; q[2] = az / g; q[3] = -ay / g;
  readLean();
}

void turn(float x, float y, float z, float dt) {  // deg/s about the rocket's own axes
  float rate = sqrt(x * x + y * y + z * z), half = rate * dt / 2 / DEG;
  float s = rate > 0 ? sin(half) / rate : 0, c = cos(half), w = q[0], a = q[1], b = q[2], d = q[3];
  x *= s; y *= s; z *= s;
  q[0] = w * c - a * x - b * y - d * z;
  q[1] = w * x + a * c + b * z - d * y;
  q[2] = w * y - a * z + b * c + d * x;
  q[3] = w * z + a * y - b * x + d * c;
  readLean();
}

void calibrate() {
  LINK.println(F("# Measuring gyro drift, keep the rocket still"));
  for (;;) {
    float sx = 0, sy = 0, sz = 0, lo = 1e6, hi = -1e6;
    gxBias = gyBias = gzBias = 0;
    for (int i = 0; i < 300; i++) {
      if (!readMpu()) halt(F("# MPU6050 stopped answering, check its wiring"));
      sx += gx; sy += gy; sz += gz;
      lo = min(lo, min(gx, min(gy, gz))); hi = max(hi, max(gx, max(gy, gz)));
      delay(5);
    }
    gxBias = sx / 300; gyBias = sy / 300; gzBias = sz / 300;
    if (hi - lo < 12) return;
    LINK.println(F("# The rocket moved, measuring again"));
  }
}

// One format for the radio and the card, so the app reads both the same way.
void printRow(Print &out, const Row &r) {
  out.print(r.t); out.print(',');
  out.print(r.alt, 1); out.print(',');
  out.print(r.acc, 1); out.print(',');
  out.print(r.pitch, 2); out.print(','); out.print(r.yaw, 2); out.print(',');
  out.print(r.gimbalP, 2); out.print(','); out.print(r.gimbalY, 2);
}

#ifdef LOGGING
// A card write can pause the board for a tenth of a second, which would freeze the steering.
// So the burn stays in memory, and is written the moment the motor is out or the rocket tips over.
// shortcut: power lost during the burn loses that log, use a flash chip if that happens
const unsigned long KEEP = 1024, BEFORE = 100;  // rows at 50 a second: 20 s, and 2 s from before launch
Row kept[KEEP];
unsigned long added = 0, written = 0, lastFlush = 0;
File logFile;
char logName[12];
bool cardOk = false;

void nextLog() {
  for (int i = 0; cardOk && i < 1000; i++) {
    snprintf(logName, sizeof logName, "LOG%03d.CSV", i);
    if (!SD.exists(logName)) return;
  }
  cardOk = false;
}

void keepRow(const Row &r) {
  kept[added++ % KEEP] = r;
  unsigned long most = state == PAD && !logFile ? BEFORE : KEEP;
  if (added - written > most) written = added - most;
}

void writeLog(unsigned long now) {
  if (!cardOk || state == BOOST) return;
  if (!logFile) {
    if (state == PAD) return;
    logFile = SD.open(logName, FILE_WRITE);
    if (!logFile) { cardOk = false; return; }
    logFile.println(F("t,alt,acc,pitch,yaw,gimbal_p,gimbal_y"));
  }
  for (byte i = 0; i < 20 && written < added; i++)  {
    printRow(logFile, kept[written++ % KEEP]);
    if (!logFile.println()) { cardOk = false; logFile.close(); return; }
  }
  if (state == PAD && written == added) { logFile.close(); nextLog(); }
  else if (now - lastFlush > 500) { lastFlush = now; logFile.flush(); }  // a hard landing loses half a second at most
}

void reportCard() {  // repeated on the pad, because opening the port does not restart a Teensy
  static unsigned long last = 0;
  if (state != PAD || millis() - last < 5000) return;
  last = millis();
  if (cardOk) { LINK.print(F("# SD card ready, next flight saves to ")); LINK.println(logName); }
  else LINK.println(F("# SD card missing, full or faulty, flights will not be saved on board"));
}
#endif

bool sane(float g) { return g >= 0 && g <= 10; }  // also false for NaN

// Every line of data ends in "*" and the XOR of the characters before it, so the app can drop rows the radio damaged.
struct Sealed : public Print {
  byte sum = 0;
  size_t write(uint8_t c) override { sum ^= c; return LINK.write(c); }
  void end() { LINK.print('*'); if (sum < 16) LINK.print('0'); LINK.println(sum, HEX); sum = 0; }
};

bool unseal(char *s) {  // commands carry the same check, because a damaged gain could crash the rocket
  char *star = strrchr(s, '*');
  if (!star) return false;
  byte sum = 0;
  for (char *c = s; c < star; c++) sum ^= *c;
  *star = 0;
  return strtol(star + 1, 0, 16) == sum && strlen(star + 1) == 2;
}

void command(char *s) {
  if (state != PAD) return;
  if (!unseal(s)) { LINK.println(F("# that command arrived damaged, nothing changed")); return; }
  if (s[0] == 'T') { testAt = millis(); LINK.println(F("# motor mount: pitch +5 for 1 s, then yaw +5 for 1 s")); return; }
  if (s[0] != 'G' || s[1] != ',') return;
  Gains g; char *end = s + 1;
  g.mark = MARK;
  float *into[] = { &g.kp, &g.ki, &g.kd };
  for (byte i = 0; i < 3; i++) {
    char *from = end + 1;
    if (*end != ',') { LINK.println(F("# gains not understood, kept the old ones")); return; }
    *into[i] = strtod(from, &end);
    if (end == from || !sane(*into[i])) { LINK.println(F("# gains out of range, kept the old ones")); return; }
  }
  if (*end) { LINK.println(F("# gains not understood, kept the old ones")); return; }
  gains = g; EEPROM.put(0, gains);
  printGains();
}
void printGains() {
  LINK.print(F("# gains saved: ")); LINK.print(gains.kp, 4); LINK.print(' ');
  LINK.print(gains.ki, 4); LINK.print(' '); LINK.println(gains.kd, 4);
}

void readCommands() {
  static char buf[48]; static byte n = 0;
  while (LINK.available()) {
    char c = LINK.read();
    if (c == '\n') { buf[n] = 0; if (n < sizeof(buf) - 1) command(buf); n = 0; }
    else if (c != '\r' && n < sizeof(buf) - 1) buf[n++] = c;
  }
}

void setup() {
  LINK.begin(115200);
  Wire.begin(); Wire.setClock(400000);
#ifdef WIRE_HAS_TIMEOUT
  Wire.setWireTimeout(3000, true);  // a loose wire must not freeze the servos mid-burn
#endif
  pitchServo.attach(PITCH_PIN); yawServo.attach(YAW_PIN);
  moveMotor(0, 0);
  setMpu(0x6B, 1);     // wake, gyro clock
  setMpu(0x1A, 3);     // 44 Hz filter, hides motor vibration
  setMpu(0x1B, 0x10);  // ±1000 deg/s
  setMpu(0x1C, 0x18);  // ±16 g
  delay(100);
  if (!readMpu()) halt(F("# MPU6050 not found, check its wiring"));
  if (!bmp.begin(0x76) && !bmp.begin(0x77)) halt(F("# BMP280 not found, check its wiring"));
  bmp.setSampling(Adafruit_BMP280::MODE_NORMAL, Adafruit_BMP280::SAMPLING_X1, Adafruit_BMP280::SAMPLING_X4, Adafruit_BMP280::FILTER_X2, Adafruit_BMP280::STANDBY_MS_1);
  EEPROM.get(0, gains);
  if (gains.mark != MARK || !sane(gains.kp) || !sane(gains.ki) || !sane(gains.kd)) gains = { MARK, 0, 0, 0 };
#ifdef LOGGING
  cardOk = SD.begin(BUILTIN_SDCARD);
  nextLog();
#endif
  calibrate();
  startLean();
  printGains();
  Sealed line;
  line.print(F("t,alt,acc,pitch,yaw,gimbal_p,gimbal_y")); line.end();
  lastLoop = micros(); quietSince = millis(); quietAlt = alt = bmp.readAltitude(1013.25);
}

void loop() {
  readCommands();
  unsigned long us = micros();
  if (us - lastLoop < 10000) return;  // 100 Hz
  float dt = min((us - lastLoop) * 1e-6, 0.05);
  lastLoop = us;
  unsigned long now = millis();

  bool sample = tick++ % 2;  // 50 Hz
  if (sample) alt = bmp.readAltitude(1013.25);

  if (!readMpu()) {  // no reading: straighten the motor instead of steering blind
    moveMotor(0, 0);
    if (state == BOOST && ++missed > 50) state = COAST;
  } else {
    missed = 0;
    float total = sqrt(ax * ax + ay * ay + az * az);
    bool still = fabs(total - 9.81) < 1 && fabs(gx) < 5 && fabs(gy) < 5 && fabs(gz) < 5;
    // Hanging steady under a parachute feels still too, so the height must also stop changing.
    if (!still || fabs(alt - quietAlt) > 2) { quietSince = now; quietAlt = alt; }

    // Standing still, gravity shows which way is up, so lean toward that to cancel gyro drift.
    float fix = state == PAD && still ? 2 * DEG / total : 0;
    turn(gx + fix * (ay * upZ - az * upY), gy + fix * (az * upX - ax * upZ), gz + fix * (ax * upY - ay * upX), dt);

    if (state == PAD) {
      count = ax > 14 ? count + 1 : 0;
      unsigned long test = now - testAt;
      bool testing = testAt && test < 2000;
      moveMotor(testing && test < 1000 ? GIMBAL_MAX : 0, testing && test >= 1000 ? GIMBAL_MAX : 0);
      if (count >= 5) { state = BOOST; count = 0; pitchSum = yawSum = 0; testAt = 0; }  // 50 ms of thrust
    } else if (state == BOOST) {
      count = ax < 5 ? count + 1 : 0;
      if (count >= 3 || fabs(pitch) > 45 || fabs(yaw) > 45) { state = COAST; count = 0; moveMotor(0, 0); }
      else {
        // The remembered lean points somewhere fixed in the sky, so it must turn as the rocket rolls beneath it.
        float roll = gx * dt / DEG, sum = pitchSum;
        pitchSum += roll * yawSum; yawSum -= roll * sum;
        float p = control(pitch, gy, pitchSum, dt);
        moveMotor(p, control(yaw, gz, yawSum, dt));
      }
    } else if (now - quietSince > 5000) state = PAD;  // landed, or a knock on the bench
  }

  Row row = { now, alt, ax, pitch, yaw, gimbalP, gimbalY };
  if (now - lastSend >= 50) { lastSend = now; Sealed line; printRow(line, row); line.end(); }
#ifdef LOGGING
  if (sample) keepRow(row);
  writeLog(now);
  reportCard();
#endif
}
