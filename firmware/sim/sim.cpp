// Flies the real plumb.ino on a computer, with pretend sensors, servos and SD card, and checks what it does.
// From this folder: clang++ -std=c++17 -I. -o sim.exe sim.cpp   then run sim.exe
#define ARDUINO_TEENSY41
#define _CRT_SECURE_NO_WARNINGS
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <string>
typedef uint8_t byte;
struct __FlashStringHelper;
#define F(x) reinterpret_cast<const __FlashStringHelper *>(x)
#define min(a, b) ((a) < (b) ? (a) : (b))
#define max(a, b) ((a) > (b) ? (a) : (b))
#define constrain(x, a, b) ((x) < (a) ? (a) : ((x) > (b) ? (b) : (x)))

// ---- The pretend rocket
double nowUs = 0, launchAt = 1e18, h = 0, v = 0, motor[2] = {0, 0};
double up[3] = {1, 0, 0};               // up, as seen from the rocket: nose, then the pitch and yaw axes
double spin = 0, rate[2] = {0, 0};      // roll, then pitch and yaw rates, deg/s
double gain[2] = {150, 150};
const double RAD = 57.2957795;
double lean() { return acos(max(-1.0, min(1.0, up[0]))) * RAD; }
void stand(double p, double y) {
  up[0] = 1; up[1] = -tan(y / RAD); up[2] = tan(p / RAD);
  double n = sqrt(up[0] * up[0] + up[1] * up[1] + up[2] * up[2]);
  for (double &u : up) u /= n;
  rate[0] = rate[1] = 0;
}
void rotate(double dt) {  // a direction fixed in the sky moves by -rate x up in the rocket's own frame
  double w[3] = {spin / RAD, rate[0] / RAD, rate[1] / RAD}, u[3] = {up[0], up[1], up[2]};
  up[0] -= (w[1] * u[2] - w[2] * u[1]) * dt; up[1] -= (w[2] * u[0] - w[0] * u[2]) * dt; up[2] -= (w[0] * u[1] - w[1] * u[0]) * dt;
  double n = sqrt(up[0] * up[0] + up[1] * up[1] + up[2] * up[2]);
  for (double &x : up) x /= n;
}
bool imuWorks = true, cardIn = true;
int cardUseUnderPower = 0;
const double BURN = 3.4;
double flying() { return (nowUs - launchAt) / 1e6; }
bool burning() { return flying() >= 0 && flying() < BURN; }
double thrustAcc() { return burning() ? 18 : h > 0 && v > -4 ? 0 : 9.81; }
void pass(double us) {
  for (; us > 0; us -= 200) {
    double dt = min(us, 200.0) / 1e6;
    nowUs += dt * 1e6;
    if (flying() < 0) continue;
    if (burning()) {
      double p = rate[0], y = rate[1], s = spin / RAD;  // a slim rolling body: pitch and yaw rates feed each other
      rate[0] += (gain[0] * (motor[0] + 0.4) + s * y) * dt;
      rate[1] += (gain[1] * (motor[1] + 0.4) - s * p) * dt;
      rotate(dt);
    } else stand(0, 0), spin = 0;  // hangs straight and steady, the hard case for landing
    v = max(v + (thrustAcc() - 9.81) * dt, -5.0);
    h += v * dt;
    if (h <= 0 && !burning()) h = v = 0;
  }
}
unsigned long micros() { return (unsigned long)nowUs; }
unsigned long millis() { return (unsigned long)(nowUs / 1000); }
void delay(unsigned long ms) { pass(ms * 1000.0); }
double noise(double size) { return size * (rand() / (double)RAND_MAX - 0.5) * 2; }

// ---- Pretend Arduino parts
#define HEX 16
struct Print {
  virtual size_t write(uint8_t c) = 0;
  size_t put(const std::string &s) { size_t n = 0; for (char c : s) n += write((uint8_t)c); return n; }
  size_t print(const char *s) { return put(s); }
  size_t print(const __FlashStringHelper *s) { return put(reinterpret_cast<const char *>(s)); }
  size_t print(char c) { return put(std::string(1, c)); }
  size_t print(byte n, int) { char b[8]; snprintf(b, sizeof b, "%X", n); return put(b); }
  size_t print() { return 1; }
  size_t print(unsigned long n) { return put(std::to_string(n)); }
  size_t print(double n, int digits) { char b[40]; snprintf(b, sizeof b, "%.*f", digits, n); return put(b); }
  template <class... T> size_t println(T... a) { size_t n = print(a...); return n ? n + put("\r\n") : 0; }
};
struct SerialPort : Print {
  std::string sent, typed;
  size_t write(uint8_t c) override { sent += (char)c; return 1; }
  void begin(long) {}
  int available() { return (int)typed.size(); }
  int read() { char c = typed[0]; typed.erase(0, 1); return c; }
} Serial;
struct WireBus {
  int at = 0;
  byte data[14];
  void begin() {} void setClock(long) {} void beginTransmission(byte) {} void write(byte) {}
  byte endTransmission(bool = true) { return imuWorks ? 0 : 2; }
  byte requestFrom(byte, byte) {
    double a = thrustAcc(), nose = burning() ? a : a * up[0], g = burning() ? 0 : a;
    double values[7] = {nose / 9.81 * 2048, g * up[1] / 9.81 * 2048, g * up[2] / 9.81 * 2048, 0, (spin + 2.0 + noise(0.3)) * 32.8,
                        (rate[0] + 1.2 + noise(0.3)) * 32.8, (rate[1] - 0.8 + noise(0.3)) * 32.8};
    for (int i = 0; i < 7; i++) { int16_t n = (int16_t)lround(values[i]); data[2 * i] = (byte)((uint16_t)n >> 8); data[2 * i + 1] = (byte)n; }
    at = 0;
    return 14;
  }
  int read() { return data[at++]; }
} Wire;
struct Servo {
  int pin = 0;
  void attach(int p) { pin = p; }
  void writeMicroseconds(int us) { motor[pin == 9 ? 0 : 1] = (us - 1500) / 10.3; }
};
struct { byte cells[64]; template <class T> void get(int a, T &t) { memcpy(&t, cells + a, sizeof t); } template <class T> void put(int a, const T &t) { memcpy(cells + a, &t, sizeof t); } } EEPROM;
struct Adafruit_BMP280 {
  enum { MODE_NORMAL, SAMPLING_X1, SAMPLING_X4, FILTER_X2, STANDBY_MS_1 };
  bool begin(byte) { return true; }
  void setSampling(int, int, int, int, int) {}
  float readAltitude(float) { return (float)(120 + h + noise(0.3)); }
};
#define BUILTIN_SDCARD 254
#define FILE_WRITE 1
std::map<std::string, std::string> card;  // name to contents, safe only once flushed
void useCard() { if (burning()) cardUseUnderPower++; }
struct File : Print {
  std::string name, unsaved;
  bool open = false;
  explicit operator bool() const { return open; }
  size_t write(uint8_t c) override { useCard(); if (!cardIn) return 0; unsaved += (char)c; return 1; }
  void flush() { useCard(); pass(100000); card[name] += unsaved; unsaved.clear(); }  // the slow part of a real card
  void close() { if (open) flush(); open = false; }
};
struct { bool begin(int) { return cardIn; } bool exists(const char *n) { return card.count(n); }
  File open(const char *n, int) { useCard(); File f; f.name = n; f.open = cardIn; return f; } } SD;

void moveMotor(float, float);
void printGains();
#include "../plumb/plumb.ino"

// ---- Flights
int failed = 0;
void check(const char *what, bool pass) { printf("%s  %s\n", pass ? "pass" : "FAIL", what); failed += !pass; }
void run(double seconds) { for (double end = nowUs + seconds * 1e6; nowUs < end;) { loop(); pass(200); } }
double fly(double seconds, double roll = 0) {  // returns the worst lean after the first second of the burn
  stand(4, -3);
  run(8);
  launchAt = nowUs; spin = roll;
  double worst = 0, end = nowUs + seconds * 1e6;
  while (nowUs < end) {
    loop(); pass(200);
    if (burning() && flying() > 1) worst = max(worst, lean());
  }
  return worst;
}
void type(std::string s) {  // as the app sends it
  byte sum = 0; for (char c : s) sum ^= c;
  char end[8]; snprintf(end, sizeof end, "*%02X\n", sum); Serial.typed += s + end;
}
long rowsIn(const std::string &s) { long n = 0; for (char c : s) n += c == '\n'; return n; }

int main() {
  setup();
  check("a new board has zero gains", gains.kp == 0 && gains.ki == 0 && gains.kd == 0);
  type("G,0.3,0.1,99"); run(0.1);
  check("refuses gains out of range", gains.kp == 0);
  type("G,0.3,0.1,0.06"); Serial.typed[2] = '8'; run(0.1);
  check("refuses gains damaged on the way", gains.kp == 0);
  type("G,0.3,0.1,0.06"); run(0.1);
  check("takes and stores good gains", fabs(gains.kp - 0.3) < 1e-6 && Serial.sent.find("# gains saved: 0.3000") != std::string::npos);
  type("T"); run(0.5);
  check("motor mount test moves pitch, then yaw", motor[0] > 4.8 && fabs(motor[1]) < 0.1 && (run(1), motor[1] > 4.8 && fabs(motor[0]) < 0.1));
  run(2);

  double worst = 0;
  stand(20, -15); run(8);
  check("reads a standing lean", fabs(pitch - 20) < 0.5 && fabs(yaw + 15) < 0.5);
  { std::string s = Serial.sent.substr(Serial.sent.rfind('\n', Serial.sent.size() - 2) + 1); byte sum = 0; size_t star = s.find('*');
    for (size_t i = 0; i < star; i++) sum ^= s[i];
    check("rows end in a correct checksum", star != std::string::npos && strtol(s.c_str() + star + 1, 0, 16) == sum); }

  worst = fly(5);
  check("holds the rocket within 3 degrees after the first second", worst < 3);
  check("saves to the card while still in the air", rowsIn(card["LOG000.CSV"]) > 150);
  check("never touches the card under power", cardUseUnderPower == 0);
  run(8);
  check("a steady parachute descent is not a landing", state == COAST && h > 0);
  run(30);
  check("closes the log after landing and picks the next name", state == PAD && !logFile && !strcmp(logName, "LOG001.CSV"));
  FILE *f = fopen("LOG000.CSV", "wb"); fputs(card["LOG000.CSV"].c_str(), f); fclose(f);

  Serial.sent.clear(); run(6);
  check("reports the card on the pad", Serial.sent.find("# SD card ready, next flight saves to LOG001.CSV") != std::string::npos);

  worst = fly(3.3, 120);
  printf("      rolling at 120 deg/s: worst lean %.1f, sketch off by %.1f\n", worst, fabs(acos(min(1.0f, upX)) * RAD - lean()));
  check("holds a rocket that rolls 120 degrees a second", worst < 4 && fabs(acos(min(1.0f, upX)) * RAD - lean()) < 1);
  run(45);

  gain[0] = -150;  // steering wired backwards
  fly(1.5);
  check("gives up steering past 45 degrees and saves at once", state == COAST && motor[0] == 0 && rowsIn(card["LOG002.CSV"]) > 100);
  gain[0] = 150; run(45);

  fly(1); imuWorks = false; run(2);
  check("a dead motion sensor straightens the motor and saves the log", motor[0] == 0 && motor[1] == 0 && rowsIn(card["LOG003.CSV"]) > 50);
  imuWorks = true; run(45);

  cardIn = false;
  worst = fly(45);
  check("losing the card does not affect steering", worst < 3 && state == PAD);
  Serial.sent.clear(); run(6);
  check("reports the lost card", Serial.sent.find("# SD card missing") != std::string::npos);
  printf("%d failed\n", failed);
  return failed;
}
