# YushiGo — Flutter Implementation Guide

Covers every endpoint the mobile apps need (rider app + driver/partner app), the Socket.IO
realtime contract, and the payment flows. Written against the actual backend in `Backend/src`.

---

## 0. Ground rules (read this first, it saves you a week)

| Thing | Value |
|---|---|
| Base URL | `https://yushigo.com/api/v1` (`/api` is an alias mount — same router, use `/api/v1`) |
| Socket.IO | `https://yushigo.com` (default path `/socket.io`) |
| Static files | `https://yushigo.com/uploads/...` |
| Health check | `GET https://yushigo.com/health` |
| Auth header | `Authorization: Bearer <jwt>` |
| Body format | JSON only. **There is no multipart anywhere** — images go up as base64 data URLs |
| Max body | 25 MB |

### Response envelope

Every success:

```json
{ "success": true, "data": { } }
```

Every failure (`Backend/src/modules/taxi/middlewares/errorMiddleware.js`):

```json
{ "success": false, "message": "human readable", "details": {} }
```

Mongoose validation failures return `{ success:false, message:"Validation failed", errors:[...] }`,
duplicate keys return 409 `{ success:false, message:"Duplicate value error", details:{...} }`.

So: unwrap `data` in one place, never per-call.

### JWT + roles

`signAccessToken({ sub, role })` — payload is `{ sub: <mongo id>, role }`. Roles that exist:

`user`, `driver`, `owner`, `pooling_driver`, `bus_driver`, `service_center`,
`service_center_staff`, `admin`.

The **same driver app binary serves 6 of those roles**. `POST /drivers/auth/verify-otp` tells you
which role the token carries — branch your home screen on it, don't hardcode `driver`.

Auth failures worth handling explicitly:

| Status | `message` | Meaning |
|---|---|---|
| 401 | `jwt expired` | token expired → force re-login (there is **no refresh token endpoint**) |
| 401 | `Invalid authorization token` | garbage / tampered token |
| 401 | `Authenticated account no longer exists` | account deleted server-side |
| 403 | `Driver account is pending approval` | onboarding not approved → show pending screen |
| 403 | `... is inactive` | blocked account |

Some driver endpoints pass `allowPending: true` (`/drivers/me`, `/drivers/fcm-token`,
`/drivers/documents/*`) so a pending driver can still see their status and re-upload documents.
Everything else 403s until approved.

### Rate limits

Server-side limits exist on: login, OTP send, OTP verify, ride creation, payment order creation,
and `GET /rides/available-drivers`. On breach you get 429 with a message. The socket `requestRide`
event is limited to **10 per 10 minutes**. Debounce "available drivers" polling to >= 5s and never
retry a 429 immediately.

### Images

`POST /common/upload/image` — public, no auth.

```json
{ "image": "data:image/jpeg;base64,/9j/4AAQ...", "folder": "profile" }
```

returns `{ "success": true, "data": { "url": "...", "publicId": "...", "format": "jpg" } }`.

Upload first, then send the returned `url` string in whatever field wants an image.
Compress before encoding — base64 inflates ~33% and the cap is 25 MB for the whole request.

---

## 1. Project setup

```yaml
dependencies:
  dio: ^5.4.0
  socket_io_client: ^2.0.3+1        # MUST be v2 -> Socket.IO server v4
  flutter_secure_storage: ^9.0.0
  flutter_riverpod: ^2.4.0          # or provider/bloc, doesn't matter
  google_maps_flutter: ^2.5.0
  geolocator: ^11.0.0
  firebase_core: ^2.24.0
  firebase_messaging: ^14.7.0
  razorpay_flutter: ^1.3.7
  url_launcher: ^6.2.0              # PhonePe redirect
  image_picker: ^1.0.7
  flutter_image_compress: ^2.1.0
```

Folder layout — keep it flat, this API is wide but shallow:

```
lib/
  core/    api_client.dart  socket_service.dart  token_store.dart
  models/  ride.dart  user.dart  driver.dart      # only where it earns its keep
  api/     auth_api.dart  ride_api.dart  wallet_api.dart ...
  features/...
```

**Do not generate a Dart model for all ~350 endpoints.** Type the six payloads you touch on every
screen (ride realtime state, user, driver, wallet, vehicle type, socket ride request) and read the
rest straight off `Map<String, dynamic>`. Half of this API is admin CRUD you'll never call.

---

## 2. Core plumbing

### `core/api_client.dart`

```dart
import 'package:dio/dio.dart';

class ApiException implements Exception {
  ApiException(this.status, this.message, this.body);
  final int status;
  final String message;
  final dynamic body;
  bool get isAuthExpired => status == 401;
  bool get isPendingApproval => status == 403 && message.contains('pending approval');
  @override
  String toString() => message;
}

class ApiClient {
  ApiClient(this._tokens) {
    dio = Dio(BaseOptions(
      baseUrl: 'https://yushigo.com/api/v1',
      connectTimeout: const Duration(seconds: 15),
      receiveTimeout: const Duration(seconds: 30),
      headers: {'Content-Type': 'application/json'},
    ));

    dio.interceptors.add(InterceptorsWrapper(onRequest: (o, h) async {
      final t = await _tokens.read();
      if (t != null) o.headers['Authorization'] = 'Bearer $t';
      h.next(o);
    }));
  }

  final TokenStore _tokens;
  late final Dio dio;

  /// Unwraps { success, data } — every endpoint in this backend uses it.
  Future<T> _send<T>(Future<Response> Function() run) async {
    try {
      final res = await run();
      final body = res.data;
      if (body is Map && body['success'] == false) {
        throw ApiException(res.statusCode ?? 0, '${body['message']}', body);
      }
      return (body is Map ? body['data'] : body) as T;
    } on DioException catch (e) {
      final body = e.response?.data;
      if (body is Map && body['message'] != null) {
        throw ApiException(e.response?.statusCode ?? 0, '${body['message']}', body);
      }
      throw ApiException(0, e.message ?? 'Network error', null);
    }
  }

  Future<T> get<T>(String p, {Map<String, dynamic>? query}) =>
      _send<T>(() => dio.get(p, queryParameters: query));
  Future<T> post<T>(String p, [Object? body]) => _send<T>(() => dio.post(p, data: body));
  Future<T> patch<T>(String p, [Object? body]) => _send<T>(() => dio.patch(p, data: body));
  Future<T> delete<T>(String p, [Object? body]) => _send<T>(() => dio.delete(p, data: body));
}
```

That's the whole HTTP layer. Every API file below is one-liners on top of it.

### `core/token_store.dart`

```dart
class TokenStore {
  static const _k = 'auth_token', _kRole = 'auth_role';
  final _s = const FlutterSecureStorage();
  Future<String?> read() => _s.read(key: _k);
  Future<String?> role() => _s.read(key: _kRole);
  Future<void> save(String token, String role) async {
    await _s.write(key: _k, value: token);
    await _s.write(key: _kRole, value: role);
  }
  Future<void> clear() => _s.deleteAll();
}
```

There is no refresh endpoint. On `401 jwt expired`: clear storage, drop to the login screen.
Token lifetime comes from server env (`JWT_EXPIRES_IN`) — don't assume a value, just react to 401.

### `core/socket_service.dart`

The token goes in the **handshake `auth`**, not a header (server reads `socket.handshake.auth.token`).

```dart
import 'package:socket_io_client/socket_io_client.dart' as IO;

class SocketService {
  IO.Socket? _s;
  IO.Socket get socket => _s!;

  void connect(String jwt) {
    _s?.dispose();
    _s = IO.io('https://yushigo.com', IO.OptionBuilder()
        .setTransports(['websocket'])
        .setAuth({'token': jwt})           // <- server reads handshake.auth.token
        .enableReconnection()
        .setReconnectionDelay(1000)
        .setReconnectionDelayMax(8000)
        .build());

    _s!.onConnect((_) => _s!.emit('ride:rejoin-current')); // survive app restarts
    _s!.on('errorMessage', (d) => debugPrint('socket error: ${d['message']}'));
    _s!.connect();
  }

  void disconnect() { _s?.dispose(); _s = null; }
  void on(String e, void Function(dynamic) f) => _s?.on(e, f);
  void off(String e) => _s?.off(e);
  void emit(String e, [Object? d]) => _s?.emit(e, d);
}
```

Connect **right after login** and keep it alive for the whole session. The server:

- auto-joins you to `user:<id>` / `driver:<id>` and the support-chat rooms on connect;
- for drivers, writes `socketId` onto the Driver document — **if the socket is down the driver
  receives no `rideRequest` events** (they still get an FCM push, see §12);
- clears `socketId` on disconnect.

**On every cold start and app-resume, emit `ride:rejoin-current`.** It rejoins the active ride room
and replies with `ride:state` (or `null`). That's how you restore an in-progress ride.

---

# PART A — RIDER APP

## 3. Auth (user)

Primary flow is OTP. Password login exists as a fallback.

| Method | Path | Auth | Body / notes |
|---|---|---|---|
| POST | `/users/auth/send-otp` | – | `{ phone }` 10 digits (leading `91` is stripped server-side) |
| POST | `/users/auth/verify-otp` | – | `{ phone, otp }` 4 digits |
| POST | `/users/signup` | – | after a verified OTP session |
| POST | `/users/register` | – | direct register, no OTP session required |
| POST | `/users/login` | – | `{ phone, password }` |
| POST | `/users/otp-login` | – | `{ phone }` → `{ exists, token?, user? }` |

OTP is **4 digits**, TTL **10 minutes**. In non-production the OTP is echoed back as
`data.session.debugOtp` — handy for staging, `null` in production.

`send-otp` → `201`:

```json
{ "success": true, "data": {
  "message": "OTP sent successfully",
  "exists": true,
  "session": { "phone": "9876543210", "status": "otp_sent", "debugOtp": null } } }
```

`verify-otp` branches — **this is the important bit**:

```jsonc
// existing user -> you are logged in, no signup screen
{ "success": true, "data": { "exists": true, "token": "ey...",
  "user": { "id": "...", "name": "", "phone": "", "email": "", "gender": "", "currentRideId": null } } }

// new user -> verified session held for 10 min, now call /users/signup
{ "success": true, "data": { "exists": false, "phone": "9876543210",
  "session": { "phone": "...", "status": "otp_verified", "debugOtp": null } } }
```

`POST /users/signup` body (call within 10 min of verify):

```json
{ "name": "Om", "phone": "9876543210", "email": "om@x.com", "countryCode": "+91",
  "gender": "male", "profileImage": "<url from /common/upload/image>",
  "referralCode": "USR1234ABCDEF", "employeeCode": "EMP01",
  "governmentIdProof": { "type": "aadhaar", "number": "...", "image": "<url>" } }
```

Bad referral / employee code → `400 Invalid referral code`. Existing active phone → `409`.
A soft-deleted account is silently reactivated by signup.

```dart
class AuthApi {
  AuthApi(this._c);
  final ApiClient _c;

  Future<Map<String, dynamic>> sendOtp(String phone) =>
      _c.post('/users/auth/send-otp', {'phone': phone});

  Future<Map<String, dynamic>> verifyOtp(String phone, String otp) =>
      _c.post('/users/auth/verify-otp', {'phone': phone, 'otp': otp});

  Future<Map<String, dynamic>> signup(Map<String, dynamic> body) =>
      _c.post('/users/signup', body);
}

// caller
final r = await auth.verifyOtp(phone, otp);
if (r['exists'] == true) {
  await tokens.save(r['token'], 'user');
  socket.connect(r['token']);
} else {
  goToSignup(phone);                       // 10-minute window
}
```

`currentRideId` on the user payload is non-null when a ride is in flight — use it to jump straight
into the ride screen after login.

## 4. Bootstrap and catalogs

Call `/users/bootstrap` **once on app start** — it is server-side cached and folds five settings
calls into one. Everything else here is a cold-start catalog; cache locally for the session.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/users/bootstrap` | – | modules + general/transport/customization settings + active payment gateway + home layout |
| GET | `/users/app-modules` | – | enabled modules (ride / parcel / medicine / rental / bus / pooling) |
| GET | `/users/settings/:category` | – | `general`, `transport-ride`, `customize`, `user-home-management` |
| GET | `/user-home-management` | – | home screen layout config |
| GET | `/users/vehicle-types` | – | bike/auto/car etc. **`_id` here is the `vehicleTypeId` you must send when booking** |
| GET | `/users/set-prices` | – | fare matrix |
| GET | `/users/zones` | – | operating zones |
| GET | `/users/goods-types` | – | parcel goods categories |
| GET | `/users/intercity-packages` | – | intercity package catalog |
| GET | `/users/rental-vehicles` | – | rental catalog |
| GET | `/users/service-locations` | – | cities served |
| GET | `/users/service-stores` | – | service centers |
| GET | `/common/payment-gateway` | – | which gateway is live (`razorpay` \| `phonepe`) |
| GET | `/common/referrals/translation?language=en` | – | referral copy |
| GET | `/common/referrals/settings?type=user` | – | referral rules |
| GET | `/common/ride_modules` | – | ride module list |
| GET | `/countries` | – | country / dial codes |
| GET | `/on-boarding` | – | onboarding slides |

`bootstrap` shape:

```json
{ "success": true, "data": {
  "modules": [ ... ],
  "settings": { "general": {}, "transportRide": {}, "customization": {},
                "paymentGateway": {}, "userHomeSettings": {} } } }
```

Drive the home screen off `modules` + `userHomeSettings`. Don't hardcode which services exist —
the admin panel toggles them.

## 5. The ride flow (the core of the app)

### 5.1 Statuses

```
status      : searching -> accepted -> ongoing -> completed | cancelled
liveStatus  : searching -> accepted -> arriving -> started -> arrived -> completed | cancelled
```

`status` is the coarse state you show in history. `liveStatus` drives the live screen. `arrived`
means at the destination (after `started`), `arriving` means the driver is en route to pickup.

### 5.2 Endpoints

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/rides/available-drivers` | – | `?vehicleTypeId=&lat=&lng=&maxDistance=&limit=&service_location_id=&transport_type=` — for map pins/ETA. Rate limited. `maxDistance` capped at 25000 m, `limit` at 50 |
| POST | `/rides` | user | create ride (see body below) |
| GET | `/rides` | user, driver | history — `?limit=&page=&category=` → `{ results, total, pagination }` |
| GET | `/rides/active/me` | user, driver | current ride, `data: null` when idle |
| GET | `/rides/:rideId` | participant | full detail — `driver` and `vehicle` objects, see below |
| GET | `/rides/cancellation-reasons` | user | pick-list for the cancel sheet → `{ reasons: [{ code, label }] }` |
| PATCH | `/rides/:rideId/cancel` | user | `{ reasonCode?, reasonNote? }` — see §Cancellation reasons |
| PATCH | `/rides/:rideId/status` | driver | `{ status, paymentMethod? }` |
| PATCH | `/rides/:rideId/feedback` | user | rating/review |
| GET | `/rides/app-settings/tip` | – | tip presets |
| GET | `/rides/:rideId/bids` | user | driver bids |
| PATCH | `/rides/:rideId/bids/ceiling` | user | `{ incrementSteps }` raise max fare |
| POST | `/rides/:rideId/bids/:bidId/accept` | user | pick a bid |
| GET | `/common/track/:token` | – | public share-my-ride tracking |

### Cancellation reasons

Before cancelling, show the rider a reason sheet. Load the list once per session from
`GET /rides/cancellation-reasons` — don't hardcode it, codes can be added server-side:

```json
{ "reasons": [ { "code": "driver_taking_too_long", "label": "Driver is taking too long" }, ... ] }
```

Then send the chosen code with the cancel call:

```
PATCH /rides/:rideId/cancel
{ "reasonCode": "driver_taking_too_long", "reasonNote": "" }
```

Rules the server enforces:

- `reasonCode` must be one of the codes from the list — anything else is `400 reasonCode is invalid`.
- `reasonCode: "other"` **requires** a non-empty `reasonNote`, else `400`.
- `reasonNote` is capped at 500 characters.
- Both fields are optional today so older builds keep working; a cancel with no reason is stored as
  `reasonCode: "unspecified"`. Treat the sheet as mandatory in the app.

The response echoes what was recorded, and the assigned driver receives the reason on the
`rideRequestClosed` socket event as `cancellation: { cancelledBy, reasonCode, reasonLabel, reasonNote }`.

`POST /rides` body — `pickup`, `drop`, `vehicleTypeId` are mandatory:

```json
{ "pickup": { "lat": 22.71, "lng": 75.85 },
  "drop":   { "lat": 22.75, "lng": 75.89 },
  "pickupAddress": "Vijay Nagar", "dropAddress": "Airport",
  "fare": 240, "estimatedDistanceMeters": 8200, "estimatedDurationMinutes": 22,
  "vehicleTypeId": "<_id from /users/vehicle-types>",
  "vehicleTypeIds": ["..."], "vehicleIconType": "car", "vehicleIconUrl": "...",
  "paymentMethod": "cash", "serviceType": "ride",
  "promo_code": "SAVE50", "zone_id": "...", "service_location_id": "...",
  "transport_type": "...", "scheduledAt": null,
  "bookingMode": "normal", "userMaxBidFare": 300, "bidStepAmount": 10,
  "intercity": null, "studentSafety": null }
```

Response `201`:

```json
{ "success": true, "data": {
  "ride": { },
  "realtime": { "room": "ride_<id>", "rideId": "<id>" } } }
```

`serviceType` values: `ride`, `parcel`, `medicine`. `bookingMode`: `normal` or bidding —
when the server sets `pricingNegotiationMode` to `driver_bid`, drivers counter-offer and you accept
one via `/rides/:rideId/bids/:bidId/accept`; when it's `user_increment_only`, the rider raises the
ceiling with `/bids/ceiling` and dispatch restarts at the new fare.

Coordinates accept `{lat, lng}` or `[lng, lat]` — send `{lat, lng}`, it's harder to get wrong.
Everything the server returns as GeoJSON is `[lng, lat]`. **Do not mix these up.**

### Driver and vehicle on a ride

`GET /rides/:rideId` returns `driver` and `vehicle` as objects, using the same field names the
socket payload uses:

```json
{ "driver": { "_id": "...", "name": "Rakesh Kumar", "phone": "9998887777",
              "profileImage": "...", "rating": 4.8, "totalTrips": 152,
              "vehicleNumber": "MP09AB1234", "vehicleMake": "Maruti",
              "vehicleModel": "Swift", "vehicleColor": "White", "vehicleType": "car" },
  "vehicle": { "plateNumber": "MP09AB1234", "model": "Maruti Swift",
               "color": "White", "type": "car", "imageUrl": "" },
  "lastDriverLocation": { "type": "Point", "coordinates": [75.85, 22.71] },
  "driverId": { ... } }
```

**`driver` is `null` while unassigned**, not an empty object — branch on presence, not on
`driver.name` being blank.

This used to return the raw document, so there was no `driver` key at all and the driver arrived as
a populated `driverId` instead. If your screens show a moving map marker but blank name, plate and
rating, that was the cause — `lastDriverLocation` is a real field and survived the mismatch while
every text field came back undefined. **Retest before working around it.**

`driverId` is still present and unchanged, so nothing reading the old shape breaks while you
migrate. `totalTrips` is new; it was never returned before, which is why every driver showed 0 rides.

Only `GET /rides/:rideId` has this shape today. `GET /rides/active/me` and the other ride-returning
endpoints still return the raw document — ask if you need one of those converted.

### 5.3 Socket contract — rider side

Emit:

| Event | Payload |
|---|---|
| `ride:join` | `{ rideId }` — join the room (authorization enforced) |
| `ride:rejoin-current` | `{}` — rejoin whatever's active; replies `ride:state` or `null` |
| `ride:message:send` | `{ rideId, message }` |
| `requestRide` | full ride body — socket alternative to `POST /rides` |

Listen:

| Event | When |
|---|---|
| `ride:joined` | `{ rideId, room, rejoined? }` |
| `ride:state` | full serialized ride — **your single source of truth** |
| `ride:status:updated` | `{ rideId, status, liveStatus, acceptedAt, arrivedAt, startedAt, completedAt }` |
| `ride:driver-location:updated` | `{ rideId, coordinates:[lng,lat], heading, speed, updatedAt }` — animate the car |
| `ride:driver-route:updated` | polyline for the driver's route |
| `ride:message:new` | in-ride chat message |
| `rideSearchUpdate` | dispatch progress (radius, attempt, dispatchType) |
| `rideAccepted` | `{ rideId, room, status, liveStatus, otp, driver{...}, vehicleIconUrl }` |
| `rideBidUpdated` | `{ ..., bid }` a driver bid landed |
| `rideCancelled` | ride killed (driver/system/timeout) |
| `rideRequestClosed` | request window closed |
| `driverRejectedRide` | `{ rideId, driverId }` |

**`otp` arrives on `rideAccepted` and inside `ride:state`.** The rider shows it, the driver asks
for it before starting the trip.

`ride:state` (`serializeRideRealtime`) is the payload to model properly:

```jsonc
{
  "rideId": "...", "room": "ride_...", "deliveryId": null,
  "type": "ride", "serviceType": "ride",
  "status": "accepted", "liveStatus": "arriving",
  "fare": 240, "baseFare": 240,
  "bookingMode": "normal", "pricingNegotiationMode": "none", "biddingStatus": "none",
  "bidStepAmount": 10, "bidFloorFare": 240, "userMaxBidFare": 240,
  "bidCeilingMaxFare": 240, "fareIncreaseWaitMinutes": 0, "nextFareIncreaseAt": null,
  "acceptedBidId": null,
  "estimatedDistanceMeters": 8200, "estimatedDurationMinutes": 22,
  "paymentMethod": "cash",
  "subscriptionUsage": null,           // non-null when a plan covered the fare
  "driverPaymentCollection": null,     // driver-side QR/link collection state
  "otp": "1234",
  "parcel": null, "medicine": null, "intercity": null,
  "commissionAmount": 0, "driverEarnings": 0,
  "promo": null, "pricingSnapshot": { },
  "vehicleIconType": "car", "vehicleIconUrl": "...",
  "pickupLocation": { "type": "Point", "coordinates": [75.85, 22.71] },
  "pickupAddress": "...", "dropLocation": { }, "dropAddress": "...",
  "scheduledAt": null,
  "acceptedAt": "...", "arrivedAt": null, "startedAt": null, "completedAt": null,
  "feedback": null,
  "lastDriverLocation": { "coordinates": [75.85,22.71], "heading": 90, "speed": 8, "updatedAt": "..." },
  "user": { }, "driver": { },
  "messages": [ { "id","senderRole","senderId","message","sentAt" } ]   // last 30 only
}
```

`messages` is capped at the last 30 — for older history use `GET /rides/:rideId`.

### 5.4 Wiring it up

```dart
class RideController extends ChangeNotifier {
  RideController(this._api, this._socket);
  final RideApi _api; final SocketService _socket;
  Map<String, dynamic>? ride;
  LatLng? driverPos;

  void bind() {
    _socket.on('ride:state', (d) { if (d != null) { ride = Map<String,dynamic>.from(d); notifyListeners(); } });
    _socket.on('ride:status:updated', (d) {
      ride = {...?ride, 'status': d['status'], 'liveStatus': d['liveStatus']};
      notifyListeners();
    });
    _socket.on('ride:driver-location:updated', (d) {
      final c = d['coordinates'] as List;                 // [lng, lat]
      driverPos = LatLng((c[1] as num).toDouble(), (c[0] as num).toDouble());
      notifyListeners();
    });
    _socket.on('rideAccepted', (d) { ride = {...?ride, ...Map<String,dynamic>.from(d)}; notifyListeners(); });
    _socket.on('rideCancelled', (_) { ride = null; notifyListeners(); });
  }

  Future<void> book(Map<String, dynamic> body) async {
    final res = await _api.create(body);
    _socket.emit('ride:join', {'rideId': res['realtime']['rideId']});
  }

  /// Called on resume — socket may have missed events while backgrounded.
  Future<void> resync() async {
    ride = await _api.active();          // GET /rides/active/me
    _socket.emit('ride:rejoin-current');
    notifyListeners();
  }
}
```

**Rule: socket for liveness, REST for truth.** Whenever the app comes to foreground, call
`GET /rides/active/me` and re-emit `ride:rejoin-current` — don't trust that the socket stayed alive.

## 6. Paying for a ride

Three ways to settle: cash (nothing to call), wallet, or gateway.

| Method | Path | Body |
|---|---|---|
| POST | `/rides/:rideId/complete-payment/wallet` | `{}` |
| POST | `/rides/:rideId/complete-payment/razorpay/order` | `{}` → `{ keyId, orderId, amount, currency, callbackUrl }` |
| POST | `/rides/:rideId/complete-payment/razorpay/verify` | `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }` |
| POST | `/rides/:rideId/tip/razorpay/order` | `{ amount }` |
| POST | `/rides/:rideId/tip/razorpay/verify` | same triple |

`amount` in the order response is **paise** — pass it to the Razorpay SDK unchanged.

```dart
Future<void> payWithRazorpay(String rideId) async {
  final o = await api.post('/rides/$rideId/complete-payment/razorpay/order');
  _razorpay.open({
    'key': o['keyId'],
    'order_id': o['orderId'],
    'amount': o['amount'],              // paise, already correct
    'currency': o['currency'],
    'name': 'YushiGo',
  });
}

void _onSuccess(PaymentSuccessResponse r) => api.post(
  '/rides/$rideId/complete-payment/razorpay/verify',
  {'razorpay_order_id': r.orderId,
   'razorpay_payment_id': r.paymentId,
   'razorpay_signature': r.signature});
```

**The payment is not applied until you call `verify`.** If the app dies between checkout and
verify, re-fetch the ride on next launch and check `driverPaymentCollection.status`.

PhonePe is redirect-based: create the order, `url_launcher` the returned URL, then poll
`GET .../phonepe/status/:merchantTransactionId` when the app comes back to foreground.

Which gateway to show comes from `GET /common/payment-gateway` (also in bootstrap).

## 7. Wallet, subscriptions, promos

**Wallet**

| Method | Path | Body |
|---|---|---|
| GET | `/users/wallet` | balance + transactions |
| POST | `/users/wallet/topup` | `{ amount }` (direct/admin credit path) |
| POST | `/users/wallet/transfer` | user → user |
| POST | `/users/wallet/transfer/driver` | pay a driver from wallet |
| POST | `/users/wallet/razorpay/order` | `{ amount }` (rupees) → order |
| POST | `/users/wallet/razorpay/verify` | `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }` |
| POST | `/users/wallet/phonepe/order` | `{ amount }` |
| GET | `/users/wallet/phonepe/status/:merchantTransactionId` | poll |

Note the asymmetry: you send **rupees** in the order request, you receive **paise** in the
order response. Both order endpoints are rate limited.

`/users/wallet/razorpay/callback` (GET+POST) is the gateway's server-to-server webhook — never
call it from the app.

**Subscriptions**

| Method | Path |
|---|---|
| GET | `/users/subscriptions/plans` |
| GET | `/users/subscriptions/me` |
| POST | `/users/subscriptions/purchase` |

When a plan covers a ride, `ride:state.subscriptionUsage` comes back non-null with
`fareCovered` and `ridesRemainingAfter` — surface that instead of a fare on the receipt.

**Promos**

| Method | Path | Body / query |
|---|---|---|
| POST | `/promos/validate` | `{ code, fare, service_location_id, transport_type }` |
| GET | `/promos/available` | `?service_location_id=` **required** (400 without it), `&transport_type=&limit=` |

Validate before booking, then pass `promo_code` in the `POST /rides` body — the server re-checks it.

## 8. Profile, notifications, safety

| Method | Path | Notes |
|---|---|---|
| GET | `/users/me` | profile |
| PATCH | `/users/me` | partial update — `name`, `email`, `profileImage`, `gender` |
| PUT | `/users/me/guardian-contacts` | guardian list (student-safety feature) |
| POST | `/users/profile-image` | base64 image |
| POST | `/users/me/delete-request` | account deletion request (admin approves) |
| POST | `/users/fcm-token` | `{ token, platform }` |
| GET | `/users/notifications` | list |
| DELETE | `/users/notifications/:id` | one |
| DELETE | `/users/notifications` | clear all |
| POST | `/users/sos` | SOS alert → admin dashboard |

`PATCH /users/me` updates only the keys you send. The editable set is `name`, `email`,
`profileImage` and `gender`:

```json
{ "gender": "female" }
```

`gender` is one of `male`, `female`, `other`, `prefer-not-to-say`. **Anything else is accepted and
stored as `prefer-not-to-say`** rather than rejected — the same fallback registration applies — so
send a value from a fixed picker and don't rely on a validation error to catch a typo.

**This matters beyond the profile screen.** Gender decides who can publish and book women-only
carpool rides (§10b), and only an explicit `female` qualifies there — unset and `prefer-not-to-say`
are both refused. Prompt for it during onboarding, or a user will hit a `403` in carpool with no
idea why.

Until recently this endpoint accepted `gender`, returned `200`, and saved nothing. If you tested
against an older build and concluded the field was read-only, retest.

Notifications serialize as `{ id, title, body, image, sentAt, serviceLocationId }`.

Call `POST /users/fcm-token` after login **and** on every `onTokenRefresh`. Without it the user
gets zero push.

## 8b. Student Ride — students, guardians, saved locations

All `user`-authenticated. A student is registered **once** and reused for every later ride; the
booking call will take a `studentId`, never the student's details again.

| Method | Path | Body |
|---|---|---|
| GET | `/student-ride/students` | `?includeInactive=true` to show deactivated |
| POST | `/student-ride/students` | see below |
| GET | `/student-ride/students/:studentId` | |
| PATCH | `/student-ride/students/:studentId` | any subset of the create fields |
| DELETE | `/student-ride/students/:studentId` | deactivates — history is preserved |
| POST | `/student-ride/students/:studentId/activate` | undo a deactivation |
| GET · POST | `/student-ride/students/:studentId/guardians` | |
| PATCH · DELETE | `/student-ride/guardians/:guardianId` | |
| GET · POST | `/student-ride/students/:studentId/locations` | |
| GET · PATCH · DELETE | `/student-ride/locations/:locationId` | |

**Create a student** — `dateOfBirth` is mandatory:

```json
{ "name": "Aarohi Sharma", "dateOfBirth": "2014-08-12", "gender": "female",
  "schoolName": "St. Teresa's Convent School", "className": "8-A",
  "guardians": [ { "name": "Varun Sharma", "mobile": "9876543210", "relationship": "FATHER" } ] }
```

**Age is computed by the server and cannot be set.** Send `dateOfBirth`; an `age` in the payload is
ignored. The response carries derived `age` and `isMinor`.

**The under-18 rule is enforced server-side**, so build the UI to match or the call fails:

- creating a student under 18 with no guardian → `422 GUARDIAN_REQUIRED`
- editing a DOB so the student becomes under 18 with no guardian on file → `422 GUARDIAN_REQUIRED`
- deleting the last guardian of a student under 18 → `422 LAST_GUARDIAN_REQUIRED`

`relationship` is one of `FATHER`, `MOTHER`, `GUARDIAN`, `OTHER`. The first guardian added is
automatically primary; setting `isPrimary: true` on another demotes the previous one.

**Saved locations.** `label` is one of `HOME`, `SCHOOL`, `TUITION`, `COLLEGE`, `OTHER`:

```json
{ "label": "SCHOOL", "customName": "St. Teresa's Convent School",
  "address": "Knowledge Park II, Greater Noida",
  "latitude": 28.46, "longitude": 77.51, "placeId": "google-place-id" }
```

`latitude` and `longitude` must be sent together, even on a PATCH — updating one alone is a `422`.

**Errors** carry a stable `code` alongside `message`; branch on the code, not the copy:
`STUDENT_NOT_FOUND`, `GUARDIAN_REQUIRED`, `LAST_GUARDIAN_REQUIRED`, `INVALID_DATE_OF_BIRTH`,
`INVALID_LOCATION`, `LOCATION_NOT_FOUND`, `GUARDIAN_NOT_FOUND`, `STUDENT_INACTIVE`.

Anything belonging to another user returns **404, not 403** — deliberately, so ids cannot be probed.
Treat it as "not found" in the UI.


### Booking a student ride

A student is registered once; the booking references `student_id` and never repeats their details.

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/student-ride/rides` | user | book — see below |
| GET | `/student-ride/rides` | user | `?student_id=&status=` |
| GET | `/student-ride/rides/upcoming` | user | sorted by `scheduledAt` |
| GET | `/student-ride/rides/:studentRideId` | user | detail + full timeline |
| POST | `/student-ride/rides/:studentRideId/cancel` | user | `{ reason }` |
| POST | `/student-ride/rides/:studentRideId/otp/:kind/reissue` | user | `kind` = `pickup` or `drop` |
| POST | `/student-ride/rides/:studentRideId/:kind/verify` | **driver** | `{ otp }` |
| POST | `/student-ride/rides/:studentRideId/status` | **driver** | `{ status }` |

**Book** — pass saved-location ids and the backend resolves them:

```json
{ "student_id": "...", "pickup_saved_location_id": "...",
  "destination_saved_location_id": "...", "scheduled_at": "2026-09-06T08:00:00+05:30" }
```

You may send inline `pickup` / `destination` objects (`{ address, latitude, longitude }`) instead.

**The response contains `pickupOtp` in plaintext. That is the only time you will ever see it.**
Show it to the rider; it is not in ride detail, not in the timeline, and not recoverable. If they
lose it, call the reissue endpoint — that mints a new code and invalidates the old one.

Everywhere else you get OTP *state* only:

```json
"pickupOtp": { "issued": true, "verified": false, "expiresAt": "...", "attemptsRemaining": 5 }
```

**Addresses are snapshotted at booking.** Editing a saved HOME afterwards does not change where an
existing ride says it collected the student — deliberately, so history stays true.

### The lifecycle

```
BOOKED -> DRIVER_ASSIGNED -> DRIVER_ARRIVING -> DRIVER_ARRIVED
       -> PICKUP_OTP_VERIFIED -> RIDE_STARTED -> NEAR_DESTINATION
       -> DROP_OTP_VERIFIED -> COMPLETED
```

Terminal branches: `CANCELLED`, `NO_SHOW`, `FAILED`. **Transitions are enforced server-side** — a
status jump that skips a step returns `409 INVALID_RIDE_STATUS`. Don't drive the UI from an assumed
order; read `status`.

The **drop OTP does not exist until `RIDE_STARTED`**. It is returned once, in the response to the
status call that starts the ride.

Cancellation is only allowed up to `DRIVER_ARRIVED`. Once the student is aboard the rider cannot
cancel — the ride ends by drop-off, no-show, or an operator decision.

### OTP failure modes

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_OTP` | 400 | wrong code — an attempt was consumed |
| `OTP_EXPIRED` | 410 | past `expiresAt` — reissue |
| `OTP_ATTEMPTS_EXCEEDED` | 429 | locked out — reissue clears it |
| `OTP_ALREADY_VERIFIED` | 409 | this code is spent |
| `UNAUTHORIZED_DRIVER` | 403 | not the driver assigned to this ride |

A verification attempted at the wrong point in the lifecycle returns `INVALID_RIDE_STATUS` and does
**not** consume an attempt, so an early tap cannot burn the allowance.

### Live tracking

Socket.IO, same connection as the rest of the app:

```dart
socket.emit('student-ride:join', {'studentRideId': id});
socket.on('student-ride:status:updated', (d) => setStatus(d['status']));
socket.on('student-ride:completed', (_) => stopTracking());

// Driver position arrives on the ride event, not a student-ride one:
socket.on('ride:driver-location:updated', (d) => moveCar(d));
```

**There is no `student-ride:location:updated`.** Joining a student ride also subscribes you to the
underlying dispatch ride's room, so the driver's position arrives on the existing
`ride:driver-location:updated` event. The `student-ride:joined` acknowledgement includes the
`rideId` if you need to correlate. An earlier build defined a student-specific location event that
was never emitted; it has been removed rather than left as a dead contract.

On `student-ride:completed` the server also removes you from both rooms. Stop your timers.

### Status now follows the driver

A student ride is two records: the `StudentRide` you read, and the dispatch ride the driver app
actually drives. The driver's progress is carried onto the student ride server-side, so
`GET /student-ride/rides/:id` returns a `status` that moves on its own as the trip proceeds.

**No app change is needed for this.** If you were seeing `BOOKED` for the whole journey, that was a
backend gap and it is fixed — retest before building any workaround. In particular, don't merge the
dispatch ride's status into the student status on the client; the server owns that mapping now.

| Driver does | Dispatch `liveStatus` | Student `status` |
|---|---|---|
| Accepts the job | `accepted` | `DRIVER_ASSIGNED` |
| Reports arrival at pickup | `arriving` | `DRIVER_ARRIVED` |
| Starts the trip | `started` | `RIDE_STARTED` |
| Reaches the destination | `arrived` | `NEAR_DESTINATION` |
| Completes | `completed` | `COMPLETED` |
| Cancels | `cancelled` | `CANCELLED` |

The sync walks the chain rather than jumping, so the timeline still shows every step even when the
driver's app skips ahead. It never runs backwards, so a late or stale update cannot un-complete a
finished ride.

`student-ride:status:updated` now fires on every one of these. Previously the event existed but was
never emitted, so only the poll worked — you can now rely on the socket and treat the poll as a
fallback.

### When a pickup happens without the OTP

The driver app can start and complete a trip through the ride engine without ever calling the
student-ride OTP endpoints. When that happens the status still advances — otherwise the parent would
sit on "finding driver" for the whole journey — but **nothing pretends the code was checked**:

```json
"pickupOtp": { "issued": true, "verified": false, ... },
"otpBypassed": { "pickup": true, "drop": false }
```

`otpBypassed.pickup` means the student was collected without the pickup code being verified. Show it.
A parent who chose a service with an OTP gate is entitled to know when the gate was not used, and the
ride timeline carries a matching `PICKUP_OTP_BYPASSED` entry with the time.

If the driver app does call the OTP endpoints, `verified` is `true`, the bypass flag stays `false`,
and the timeline records `PICKUP_OTP_VERIFIED` instead.

### One call, not two

`GET /student-ride/rides/:id` now carries the driver, vehicle and fare alongside the safety
lifecycle, so you do not need to fetch the dispatch ride separately and merge:

```json
{ "studentRideId": "...", "status": "RIDE_STARTED",
  "dispatch": { "status": "ongoing", "liveStatus": "started" },
  "driver": { "id": "...", "name": "Rakesh Kumar", "phone": "9998887777",
              "photoUrl": "...", "rating": 4.8, "totalTrips": 152 },
  "vehicle": { "plateNumber": "MP09AB1234", "model": "Maruti Swift",
               "color": "White", "type": "car", "imageUrl": "" },
  "fare": 129.78, "paymentMethod": "cash",
  "estimatedDurationMinutes": 18, "estimatedDistanceMeters": 10000,
  "lastDriverLocation": { "latitude": 22.71, "longitude": 75.85 } }
```

`driver` and `vehicle` are `null` until a driver is assigned. Every field the endpoint returned
before is unchanged, so this is safe to adopt gradually. `GET /student-ride/rides` carries the same
summary per row, so an upcoming-rides list can show the driver without a second call.

### Trip sharing

| Method | Path | Auth |
|---|---|---|
| POST | `/student-ride/rides/:studentRideId/share` | user |
| GET | `/student-ride/rides/:studentRideId/share` | user |
| DELETE | `/student-ride/rides/:studentRideId/share/:shareId` | user |

`POST` returns `{ shareUrl, token, expiresAt, guardiansNotified }`. Hand `shareUrl` to the native
share sheet. Guardians on file as emergency contacts are texted it automatically as well.

**The token is returned once and stored only as a hash** — the list endpoint shows each link's state
(`active`, `accessCount`, `lastAccessedAt`) but can never show the link again. To stop sharing, call
DELETE; it is dead on the next request.

The link opens a browser page, no app required. That page uses
`GET /public/student-ride/share/{token}` (unauthenticated) and may subscribe to live updates by
connecting the socket with `auth: { shareToken }` instead of a JWT. It receives location and status
only, and is disconnected when the ride ends.

### SOS

| Method | Path | Auth |
|---|---|---|
| POST | `/student-ride/rides/:studentRideId/sos` | user |
| GET | `/student-ride/rides/:studentRideId/sos` | user |
| PATCH | `/student-ride/sos/:emergencyId` | user |

```json
{ "latitude": 28.6139, "longitude": 77.2090, "type": "EMERGENCY" }
```

**Send it even without a GPS fix** — coordinates are optional and an alert with none is still
accepted. Only valid between `DRIVER_ARRIVING` and `NEAR_DESTINATION`.

### 8c. Student verification, Aadhaar, siblings, vehicles

**Every student is reviewed by an admin before they can ride.**

| `verificationStatus` | Parent can | Show |
|---|---|---|
| `PENDING` | view and edit the profile only | "Waiting for verification" |
| `VERIFIED` | everything | normal |
| `REJECTED` | view and edit; `rejectionReason` says why | the reason + "Edit and resubmit" |

Until `VERIFIED`, quote, booking and **adding or editing saved locations** return
`403 STUDENT_NOT_VERIFIED` with a message you can show as-is. Students that existed before this
change were approved automatically. The parent gets a push when an admin decides
(`data.type` = `student_verified` / `student_rejected`) — refresh the student then.

**Changing name, date of birth, Aadhaar or school ID sends a verified student back to `PENDING`.**
School, class, photo and phone do not. Warn the parent before saving those fields.

New fields on create / PATCH (all optional):

```json
{ "aadhaarNumber": "2341 2341 2346", "studentIdNumber": "STP-1042",
  "studentIdPhotoUrl": "https://…" }
```

Upload the school ID image first (the same image upload the profile uses), then send the URL.
The Aadhaar number is checked (12 digits, checksum — `422 INVALID_AADHAAR`) and stored encrypted.
It is **never returned**; responses carry:

```json
"aadhaar": { "provided": true, "last4": "2346", "masked": "XXXX XXXX 2346",
             "verified": false, "verifiedAt": null },
"verificationStatus": "PENDING", "verifiedAt": null, "rejectionReason": "",
"ageCategory": "child"
```

**Aadhaar OTP** (only once a KYC provider is set up — until then both return
`503 AADHAAR_PROVIDER_NOT_CONFIGURED`; hide the button and let the admin verify manually):

| POST | Body |
|---|---|
| `/student-ride/students/aadhar/initiate` | `{ "student_id": "…", "aadhaar_number": "…" }` → `{ otpSent, last4 }`; OTP goes to the Aadhaar-linked mobile |
| `/student-ride/students/aadhar/verify` | `{ "student_id": "…", "otp": "123456" }` → the updated student |

On success the **date of birth is replaced by the one on Aadhaar** and locked: a PATCH with a
different `dateOfBirth` returns `409 DOB_LOCKED` (re-sending the same value is fine). Make the DOB
field read-only when `aadhaar.verified`.

**Siblings on one ride.** Send `student_ids` instead of `student_id` on quote and booking:

```json
{ "student_ids": ["<id>", "<id>"], "vehicle_type_id": "…",
  "pickup_saved_location_id": "…", "destination_saved_location_id": "…" }
```

One ride, one driver, **one pickup code and one drop code** for all of them. Every child must be
verified and yours. A saved location of any child on the ride may be used. The response adds
`studentIds`, `students: [{ id, name, profilePhotoUrl }]` and
`multiChild: { mode, children, … }`; `student` is still the first child. The fare is flat or
per extra child by admin setting, so **always show the quote's `fare`**. More children than the
admin allows returns `422 TOO_MANY_STUDENTS`. `student_id` alone still works.

**Vehicles.** Use `GET /student-ride/vehicle-types` for the student ride vehicle picker: it lists
only types allowed to carry a student, and **never a bike or scooter**. Choosing one that is not
allowed returns `422 VEHICLE_NOT_ALLOWED`.

**Carpools on the same route.**
`GET /student-ride/rides/carpool-suggestions?from_lat=&from_lng=&to_lat=&to_lng=&date=`
returns carpool rides along that route from **verified** vehicles only, in the carpool search
result shape (§10b).

## 9. Parcel and medicine delivery

Same ride engine underneath — `serviceType` is `parcel` / `medicine` and a `Delivery` doc is
linked. Live tracking uses the exact same socket events.

**Parcel**

| Method | Path | Auth |
|---|---|---|
| POST | `/deliveries/quote` | user | `{ pickup, drop, vehicleTypeId, parcel? }` → price before booking |
| POST | `/deliveries` | user |
| GET | `/deliveries` | user |
| GET | `/deliveries/active/me` | user, driver |
| GET | `/deliveries/:deliveryId` | participant |

`POST /deliveries/quote` prices a parcel before the rider commits. It runs the same vehicle lookup
and fare maths the booking call uses, so the quote and the fare charged cannot drift apart:

```json
{ "pickup": { "lat": 22.71, "lng": 75.85 },
  "drop":   { "lat": 22.75, "lng": 75.89 },
  "vehicleTypeId": "<_id>", "parcel": { "goodsTypeId": "..." } }
```

```json
{ "vehicleTypeId": "...", "distanceKm": 6.42, "priced": true, "fare": 148.5,
  "breakdown": { "total": 148.5, "subtotal": 140, "serviceTaxPercentage": 6, "serviceTaxAmount": 8.5 } }
```

`priced: false` (and `fare: 0`) means this vehicle has no delivery pricing configured in admin —
fall back to collecting a fare in the app, which is what `POST /deliveries` does in that case too.
Vehicle/goods-type validation is identical to booking, so an invalid pair fails here first.

**Medicine**

| Method | Path | Auth |
|---|---|---|
| GET | `/medicine-orders/pharmacies` | user |
| POST | `/medicine-orders` | user |
| GET | `/medicine-orders` | user |
| GET | `/medicine-orders/active/me` | user, driver |
| GET | `/medicine-orders/:medicineOrderId` | participant |

Medicine delivery types: `home_to_pharmacy`, `pharmacy_to_home`, `hospital_pickup`,
`document_pickup`, `sample_pickup`, `return_pickup`.

**Parcel photo, size, weight and the handover (new)**

| Method | Path | Auth | |
|---|---|---|---|
| POST | `/deliveries/upload-photo` | user | `{ "image": "data:image/jpeg;base64,..." }` → `{ photoUrl }` (JPEG/PNG/WebP, ≤ 5 MB) |
| POST | `/deliveries/:deliveryId/parcel-verified` | driver | parcel matches the photo — issues the sender's pickup code |
| POST | `/deliveries/:deliveryId/verify-pickup-otp` | driver | `{ "otp": "1234" }` — starts the trip, issues the drop code |
| POST | `/deliveries/:deliveryId/verify-drop-otp` | driver | `{ "otp": "5678" }` — completes the delivery (payment settles as for any ride) |
| POST | `/deliveries/:deliveryId/otp/:kind/reissue` | user | `kind` = `pickup` or `drop`; a fresh code after expiry or 5 wrong tries |
| POST | `/deliveries/:deliveryId/cancel` | user | same body and result as `PATCH /rides/:rideId/cancel` |

New `parcel` fields on quote and booking:

```json
"parcel": { "photoUrl": "https://…", "size": "small|medium|large|custom",
            "customSize": { "length": 40, "width": 30, "height": 20 },
            "weight": 3.5,
            "senderName": "Varun", "senderMobile": "9876543210",
            "receiverName": "Asha", "receiverMobile": "9876501234" }
```

`weight` is **kilograms as a number** now (a label like `"5 kg"` is still accepted and parsed).
`customSize` is centimetres and only for `size: "custom"`.

**Quote → vehicles that fit.** When the quote has a weight or size, it adds
`suitableVehicleTypes: [{ vehicleTypeId, name, iconType, icon, maxWeightKg, maxSize }]` and
`vehicleFits` for the chosen one. Show only those. Booking a vehicle that cannot carry the parcel
returns `422 PARCEL_VEHICLE_UNSUITABLE`. Limits are set per vehicle type in admin; a type with no
limits takes anything.

**The handover** — the order is fixed:

```
accepted → arriving (driver at pickup) → parcel-verified → sender reads out pickup code
        → verify-pickup-otp (trip starts) → arrived (at drop) → receiver reads out drop code
        → verify-drop-otp (delivered)
```

- The **driver never receives a code**. The driver app shows the parcel photo
  (`parcel.photoUrl` is in every ride payload), taps *Parcel verified*, then types what the sender
  and later the receiver read out.
- The **sender** gets each code on the socket event `delivery:otp`
  `{ deliveryId, rideId, kind, otp, expiresAt }` (their own `user:<id>` room only), and can always
  re-read it from `GET /deliveries/:id` → `handover.codes.pickup` / `handover.codes.drop`. The sender
  passes the drop code to the receiver (no SMS is sent).
- Everyone on the ride gets progress without codes: `delivery:parcel-verified`,
  `delivery:picked-up`, `delivery:delivered`, each `{ deliveryId, rideId, handover }`.
- Pushes to the sender: `PARCEL_VERIFIED`, `PARCEL_PICKED_UP`, `PARCEL_DELIVERED` (the code is never
  in the push text).

`GET /deliveries/:id` and `/deliveries/active/me` now carry:

```json
"handover": { "enforced": false, "parcelVerified": true, "parcelVerifiedAt": "…",
  "pickupOtp": { "issued": true, "verified": false, "expiresAt": "…", "attemptsRemaining": 5 },
  "dropOtp":   { "issued": false, "verified": false, "expiresAt": null, "attemptsRemaining": 5 },
  "pickedUpAt": null, "deliveredAt": null,
  "codes": { "pickup": "4821", "drop": null } }      // sender only
```

Errors: `409 PARCEL_NOT_VERIFIED`, `409 PARCEL_INVALID_STEP` (e.g. not arrived yet),
`422 INVALID_OTP` (`details.attemptsRemaining`), `429 OTP_ATTEMPTS_EXCEEDED`, `410 OTP_EXPIRED`,
`409 OTP_ALREADY_VERIFIED`, `409 DELIVERY_CLOSED`.

**`handover.enforced` — the switch.** It is `false` today, so the current apps keep working
unchanged: `ride.otp` is still sent and the old driver flow still starts and completes parcels.
When both new apps ship, the backend turns on `PARCEL_OTP_ENFORCED`, and then:
- `ride.otp` is `""` for parcels everywhere (ride sockets, ride detail, history); on the delivery
  endpoints the sender's `otp` is the code to show right now;
- the driver **cannot** start without the pickup code or complete without the drop code
  (`409 PARCEL_STEP_REQUIRED`), and `parcel-verified` needs the driver marked arrived first;
- booking requires `photoUrl`, `size`, `weight`, both names and valid 10-digit mobiles
  (`422 INVALID_PARCEL`).

Build the new flow against `handover` now; do not depend on `ride.otp` for parcels.

Use `GET /users/goods-types` for the parcel category picker. Reuse your ride live-tracking screen
verbatim — `ride:state` carries `parcel` / `medicine` sub-objects and `deliveryId`.

## 10. Rentals, buses, pooling

**Rentals** (self-drive / packaged)

| Method | Path | Auth |
|---|---|---|
| GET | `/users/rental-vehicles` | – |
| POST | `/users/rental-quote-requests` | – |
| POST | `/users/rental-bookings` | user |
| GET | `/users/rental-bookings` | user |
| GET | `/users/rental-bookings/active` | user |
| POST | `/users/rental-bookings/:id/location` | user — push GPS while the rental is running |
| POST | `/users/rental-bookings/:id/end` | user |
| POST | `/users/rental-advance/razorpay/order` \| `/verify` | user |
| POST | `/users/rental-advance/phonepe/order` , GET `/status/:merchantTransactionId` | user |
| POST | `/users/rental-advance/wallet` | user |

Rental tracking is **REST polling**, not sockets — post `/location` on a timer (30–60s) while
the booking is active.

**Buses**

| Method | Path |
|---|---|
| GET | `/users/buses/routes` |
| GET | `/users/buses/search` |
| GET | `/users/buses/:id/seats` |
| POST | `/users/bus-bookings/order` → `/users/bus-bookings/verify` |
| GET | `/users/bus-bookings` , `/users/bus-bookings/:id` |
| POST | `/users/bus-bookings/:id/cancel` |
| POST | `/users/bus-bookings/:id/review` |

All bus endpoints require a user token. Seats are held server-side between `order` and `verify` —
don't let the user idle on the payment screen.

**Pooling** — the operator-run scheduled shuttle: admin-defined routes, fixed stops and
timetable, admin-set fare. **This is not the same product as Carpool in §10b**, where a user
publishes their own journey. Different endpoints, different data, both live.

| Method | Path |
|---|---|
| GET | `/users/pooling/search` |
| GET | `/users/pooling/routes/:id` |
| POST | `/users/pooling/bookings/order` → `/users/pooling/bookings/verify` |
| POST | `/users/pooling/bookings` (no-payment path) |
| GET | `/users/pooling/bookings` |

## 10b. Carpool (peer-to-peer)

A separate module from the operator-run pooling in §10 — different product, different endpoints.
Here **any user** publishes their own journey in their own car, and the same account can host one
trip and ride as a passenger on another. There is no permanent driver or passenger role.

All `user`-authenticated.

**Your vehicles** — a host's own car, not the vehicle-type catalogue:

| Method | Path |
|---|---|
| GET, POST | `/carpool/vehicles` |
| PATCH, DELETE | `/carpool/vehicles/:vehicleId` |

`{ "model": "Hyundai i20", "registrationNumber": "MP09AB1234", "seatCapacity": 4, "hasAc": true }`

**Rides:**

| Method | Path | Notes |
|---|---|---|
| POST | `/carpool/rides` | publish |
| GET | `/carpool/rides/search` | route-matched — see below |
| GET | `/carpool/rides/:rideId` | detail; `isOwner` tells you which view you got |
| GET | `/carpool/my-offered-rides` | `?status=` |
| POST | `/carpool/rides/:rideId/cancel`, `/start`, `/complete` | host only |
| GET | `/carpool/rides/:rideId/requests` | host only |

**Publish** — `available_seats` cannot exceed the vehicle's `seatCapacity`:

```json
{ "vehicle_id": "...",
  "origin": { "name": "Indore", "lat": 22.7196, "lng": 75.8577 },
  "destination": { "name": "Ujjain", "lat": 23.1765, "lng": 75.7885 },
  "pickup": { "name": "Vijay Nagar", "lat": 22.7533, "lng": 75.8937 },
  "drop": { "name": "Ujjain Bus Stand", "lat": 23.1815, "lng": 75.7682 },
  "stops": [ { "name": "Dewas", "lat": 22.9676, "lng": 76.0534, "order": 1 } ],
  "date": "2026-09-06", "departure_time": "10:30",
  "available_seats": 3, "price_per_seat": 180,
  "preferences": { "women_only": false, "ac": true,
                   "smoking_allowed": false, "luggage_allowed": true },
  "notes": "Small luggage is okay." }
```

**Women-only rides.** A host sets `preferences.women_only: true`; every occupant is then a woman,
the host included. This is **not a display flag you filter on** — the server refuses to break it at
three separate points, so the app cannot leak one of these rides to the wrong person:

| Point | Behaviour |
|---|---|
| Publishing | Only a woman can create one; anyone else gets `403 WOMEN_ONLY_RESTRICTED` |
| Search | These rides are **omitted entirely** for anyone who cannot book them — you will not see them to filter |
| Booking | Re-checked on the request, because a `rideId` can arrive from a shared link or a stale list |

Search results and ride detail carry a top-level `womenOnly` boolean so you can badge them. Only
women receive them, so the badge is reassurance rather than a filter.

**Only an explicit `gender: "female"` on the profile qualifies.** An unset gender is refused, and so
is `prefer-not-to-say` — the point of the setting is that nobody in the car is there on an
assumption. The practical consequence is that a woman who has not completed her profile is turned
away from her own category, so **prompt for gender in the profile before she reaches these screens**,
and route the `403` to the profile rather than showing a bare error. The message names the cause.
Gender is set through `PATCH /users/me` — see §8.

**Departure time and expiry.** Send `date` and `departure_time` exactly as the host typed them, in
local time — **no offset, no `Z`**. The server reads them in the market timezone (IST) and returns:

| Field | Meaning |
|---|---|
| `date`, `departureTime` | what the host typed — **display these** |
| `departureAt` | the real UTC instant it leaves |
| `expiresAt` | `departureAt` + 2 h grace; after this an unstarted ride is dead |
| `expiredAt` | set once the ride has expired, otherwise `null` |

A `PUBLISHED`/`FULL` ride that is not started by `expiresAt` becomes **`EXPIRED`** — a terminal
status, like `CANCELLED`. The server does it on its own, within a few minutes, and immediately if
anyone opens the ride. When it happens, pending requests become `REJECTED` and accepted bookings
become `CANCELLED` (`cancelledBy: "system"`), each with a `cancellationReason`; passengers get a push
(`CARPOOL_REQUEST_EXPIRED` / `CARPOOL_RIDE_EXPIRED`) and the ride room gets `carpool:status:updated`.

| Situation | Response |
|---|---|
| Publishing a time already gone today | `422 INVALID_ROUTE` — "That time has already passed today." |
| Booking after `departureAt` | `409 RIDE_NOT_AVAILABLE` — "This ride has already departed." |
| Starting after `expiresAt`, or an `EXPIRED` ride | `409 RIDE_EXPIRED` |

So on ride detail: **hide Book Seat once `departureAt` has passed**, and **hide Start once `status` is
`EXPIRED` or `expiresAt` has passed**. Between the two the host can still start — someone leaving at
09:00 can press Start at 09:12. In `/carpool/my-trips`, `EXPIRED` rides land in `status=cancelled`.

**Search** takes coordinates, not place names:

```
GET /carpool/rides/search?from_lat=&from_lng=&to_lat=&to_lng=&date=&passengers=1
```

Matching is **corridor-based**, not endpoint equality: a pickup partway along a leg matches even when
it is near no named stop. Each result carries a `match` block you can surface as the reason it was
returned:

```json
"match": { "pickupDetourKm": 0.8, "dropDetourKm": 0.2, "sharedDistanceKm": 31.4 }
```

Results are ranked by total detour, then departure time. Your own rides never appear.

**Bookings:**

| Method | Path | Who |
|---|---|---|
| POST | `/carpool/rides/:rideId/bookings` | passenger |
| GET | `/carpool/my-bookings` | passenger |
| GET | `/carpool/bookings/:bookingId` | either party |
| POST | `/carpool/bookings/:bookingId/accept`, `/reject` | host |
| POST | `/carpool/bookings/:bookingId/cancel` | passenger |

`{ "seat_count": 1, "pickup": { "name": "", "lat": 0, "lng": 0 }, "drop": { "name": "", "lat": 0, "lng": 0 } }`

**Seats are held from acceptance, not from the request.** Several passengers can hold a `PENDING`
request against the same seat and the host chooses. Show requests as "requested", not "reserved".

Booking status runs `PENDING -> ACCEPTED -> COMPLETED`, with `REJECTED` and `CANCELLED` as terminal
branches. It is **separate from ride status** (`PUBLISHED`, `FULL`, `STARTED`, `COMPLETED`,
`CANCELLED`, `EXPIRED`) — don't conflate them.

**One active booking per ride per passenger.** A repeat call while one is open returns
`409 DUPLICATE_BOOKING`, which is also what a double tap produces — treat it as success, not an
error to show. After a rejection or cancellation they may request again.

`409 SEATS_UNAVAILABLE` on accept means another passenger took the last seat between the request and
the acceptance. That is a normal race, not a bug.

`403 WOMEN_ONLY_RESTRICTED` means either the ride is women-only and the caller is not eligible, or
they tried to publish one without an eligible profile. Check `gender` before blaming the ride.

**Offering a ride needs approved documents.** Before a host's first ride:

| Method | Path | |
|---|---|---|
| POST | `/carpool/documents` | `{ "kind", "file": "data:…;base64,…", "vehicle_id"?, "expiry_date"?, "document_number"? }` |
| GET | `/carpool/documents/status` | what is uploaded, approved, missing or expired, per vehicle |

| `kind` | Belongs to | `expiry_date` |
|---|---|---|
| `driverPhoto` | the host | – |
| `drivingLicense` | the host | required |
| `rc` | a vehicle (`vehicle_id`) | optional |
| `insurance` | a vehicle (`vehicle_id`) | required |

Files are JPEG/PNG/WebP/PDF up to 8 MB. Uploading a kind again replaces it (e.g. after a
rejection). `GET /carpool/documents/status`:

```json
{ "host": { "driverPhoto": { "status": "APPROVED", … }, "drivingLicense": { … } },
  "vehicles": [ { "vehicleId": "…", "verificationStatus": "PENDING",
                  "documents": { "rc": { … }, "insurance": null },
                  "missing": ["insurance"], "canPublish": false } ],
  "canPublish": false }
```

Each document: `{ id, kind, label, url, expiryDate, expired, status, rejectionReason }` with
`status` `PENDING` / `APPROVED` / `REJECTED`. An admin reviews each one, and the host gets a push
(`CARPOOL_DOCUMENT_APPROVED` / `CARPOOL_DOCUMENT_REJECTED`). A vehicle becomes `VERIFIED` when
all four are approved and in date. Publishing with an unverified vehicle returns
`403 VEHICLE_NOT_VERIFIED`; a licence or insurance that expires before the ride date returns
`403 DOCUMENT_EXPIRED`. Route the host to the documents screen on either.

**Price ceiling.** `GET /carpool/price-limit?from_lat=&from_lng=&to_lat=&to_lng=&stops=lat,lng|lat,lng`
→ `{ distanceKm, source, ratePerKm, maxPrice, basis }`. Use `maxPrice` as the slider maximum for
`price_per_seat`. Publishing above it returns `422 PRICE_ABOVE_LIMIT`. `source` is
`google_directions` or `straight_line` (approximate); `basis` is `flat_limit` until the admin
sets a rate per km.

**Booking additions** (all optional):

```json
{ "seat_count": 1, "pickup": { … }, "drop": { … },
  "stoppage": { "name": "Petrol pump", "lat": 22.95, "lng": 76.04 },
  "offered_price": 200,
  "is_door_to_door": false }
```

- **Pickup, drop and any `stoppage` must lie along the host's route, in the direction of travel.**
  This is now checked: `422 OUTSIDE_ROUTE`. Search results already satisfy it, so this only bites
  hand-picked points.
- **`offered_price`** is per seat. A lower offer is always allowed. A higher one only with a
  `stoppage` or door-to-door (`422 INVALID_OFFER`). An offer always waits for the host, even
  with instant booking on. The booking carries `offeredPrice`, `driverPricePerSeat`,
  `pricePerSeat` (what this request is for) and `negotiationStatus`
  (`none` / `offered` / `accepted` / `rejected`). The host sees the offer in the requests list and
  gets the push `CARPOOL_OFFER_RECEIVED`.
- **Door-to-door** books the whole car: `seatCount` becomes every seat and the total is the same
  however many travel. It is only possible on a ride nobody else has asked for
  (`409 DOOR_TO_DOOR_UNAVAILABLE`), and pickup/drop may be further off the route (admin limit).

**Trips, ratings, tracking:**

| Method | Path | Notes |
|---|---|---|
| GET | `/carpool/home` | counts, `pending_requests_count`, reputation |
| GET | `/carpool/my-trips` | `?type=all,passenger,offered` and `?status=upcoming,completed,cancelled` |
| POST | `/carpool/ratings` | `{ booking_id, rating, review }` |
| GET | `/carpool/ratings/pending` | trips awaiting a rating from you |
| GET | `/carpool/me/stats` | your own reputation |
| GET | `/carpool/users/:userId/ratings` | `?role=host` or `?role=passenger` |

Ratings only open once a booking is `COMPLETED`, one per person per trip, and **the person being
rated is derived from the booking** — a `rated_user_id` in the body is ignored.

Reputation is reported **per direction**: `asHost` and `asPassenger` are separate scores and trip
counts. Someone can be a well-rated passenger and have never hosted.

Live tracking during a started ride:

```dart
socket.emit('carpool:join', {'rideId': id});
socket.on('carpool:location:updated', (d) => moveCar(d));
socket.on('carpool:status:updated', (d) => setStatus(d['status']));
// host only:
socket.emit('carpool:location:update', {'rideId': id, 'latitude': lat, 'longitude': lng});
```

Only the host may push position, only while the ride is `STARTED`, and only passengers holding a
confirmed seat may watch.

**Payment is not implemented.** Every booking is `payment_status: NOT_REQUIRED` — passengers settle
cash with the host. Do not build a payment step against these endpoints yet.

## 10c. Search a Driver (driver for the customer's own car)

A verified driver drives **the customer's own car**. Yushi Go supplies the driver, never a vehicle —
so there is no vehicle type, no fleet and no fare per km. It is a separate module from rides,
rentals and carpool, with its own endpoints, statuses and pricing. This section covers both apps:
the customer half is `user`-authenticated, the driver half `driver`-authenticated.

Home tile: **SEARCH A DRIVER** — *Your car. Your journey. Our verified drivers.* Primary actions
Hire Driver Now, Schedule a Driver, Outstation Driver; secondary Hourly Driver, Event Driver.

### Service types

| `serviceType` | What to send | Notes |
|---|---|---|
| `NOW` | `durationMinutes` (or `durationHours`) | no `scheduledAt` — the clock starts at confirmation |
| `SCHEDULED` | `scheduledAt`, `durationMinutes` | at least 60 min ahead, at most 30 days |
| `HOURLY` | `scheduledAt`, `durationHours` | billed in the admin's hourly blocks |
| `OUTSTATION` | `scheduledAt`, `destination` (required), `durationDays`, `outstationTripType` `ONE_WAY`/`ROUND_TRIP`, optional `nights` (default `durationDays - 1`) | allowances shown before confirmation |
| `EVENT` | `scheduledAt`, `eventPackageCode` | the package sets the duration and price |

Duration is 30 min to 24 h (outstation 1–15 days). A service type with no pricing set by the admin
returns `422 PRICING_NOT_CONFIGURED` — show "not available here yet", not an error.

### Customer: saved cars

| Method | Path |
|---|---|
| GET, POST | `/driver-hire/vehicles` |
| PATCH, DELETE | `/driver-hire/vehicles/:vehicleId` |

`{ "make": "Maruti", "model": "Swift", "transmission": "MANUAL", "notes": "Reverse camera" }`

That is all we collect about the car — **no registration number, no documents**. `transmission`
(`MANUAL` / `AUTOMATIC`) matters: only drivers who drive that transmission are matched.

### Customer: booking flow

| Screen | Call |
|---|---|
| 1–3. Type, trip, car | — |
| (optional) "Drivers available?" | `GET /drivers/availability?serviceType=&transmission=&scheduledAt=&durationMinutes=` → `{ available, count }` |
| 4. Fare estimate | `POST /driver-bookings/quote` |
| 5. Confirm | `POST /driver-bookings` |
| 6. Active booking | `GET /driver-bookings/:id` (poll every 10–15 s while active), `POST …/cancel`, `POST …/confirm-arrival` |
| 7. Completion | `GET /driver-bookings/:id` (`final`), `POST …/rate`, `POST /support-cases` |
| My bookings | `GET /driver-bookings?scope=active` / `?scope=past` |

**Quote:**

```json
POST /driver-bookings/quote
{ "serviceType": "SCHEDULED",
  "pickup": { "address": "MG Road, Indore", "latitude": 22.7196, "longitude": 75.8577 },
  "destination": null,
  "stops": [],
  "scheduledAt": "2026-11-02T04:30:00.000Z",
  "durationMinutes": 180,
  "vehicleId": "…",
  "serviceLocationId": "…optional…" }
```

```json
{ "quoteId": "…", "expiresAt": "…15 min…",
  "fare": { "currency": "INR",
            "lines": [ { "code": "BASE", "label": "Base fare (first 60 min)", "amount": 300 },
                       { "code": "EXTRA_TIME", "label": "Additional time (2 × 60 min)", "amount": 200 },
                       { "code": "BOOKING_FEE", "label": "Booking fee", "amount": 20 } ],
            "subtotal": 520, "tax": 26, "total": 546 },
  "terms": { "freeWaitingMinutes": 15, "waitingPerMinute": 2, "extraBlockMinutes": 60, "extraBlockFare": 100,
             "freeCancelMinutes": 5, "freeCancelBeforePickupMinutes": 60, "cancellationFee": 50,
             "lateCancellationFee": 100, "noShowWaitMinutes": 30, "noShowFee": 150,
             "tollsAndParking": "Paid by you. …", "finalFareNote": "The final fare can be higher …" } }
```

**Render every line and the whole `terms` block on the estimate screen** — the spec requires waiting,
overtime, allowance and cancellation rules to be visible before confirmation. Do not compute any
amount on the device; the server ignores fares the app sends.

**Confirm:**

```json
POST /driver-bookings
{ "quoteId": "…", "vehicleId": "…", "acceptTerms": true, "paymentMethod": "CASH", "requirements": "Wedding, formal dress please" }
```

Idempotent per quote: a double tap or a retried request returns the **same** booking (`201` both
times). A lapsed quote is `410 QUOTE_EXPIRED` — re-quote. `acceptTerms` must be `true`.

**Statuses** (show these labels):

| `status` | Label |
|---|---|
| `REQUESTED` | Finding a driver |
| `DRIVER_ASSIGNED` | Driver assigned |
| `DRIVER_EN_ROUTE` | Driver on the way |
| `DRIVER_ARRIVED` | Driver has arrived |
| `TRIP_STARTED` | Trip started |
| `TRIP_COMPLETED` | Completed |
| `CANCELLED_BY_CUSTOMER` / `CANCELLED_BY_DRIVER` / `CANCELLED_BY_ADMIN` | Cancelled |
| `EXPIRED` | No driver found (never charged) |
| `DISPUTED` | Under review |

If the assigned driver cancels, the booking normally goes **back to `REQUESTED`** (the customer gets
a "finding another driver" push) rather than ending. `timeline` lists every status with its time.

**What the customer sees once a driver is assigned:** `driver` = `{ name: "Anil K.", photo, rating,
ratingCount, verified, experienceYears }` — first name and initial only, **never a phone number**.
Use in-app support for contact. `driverLocation` appears only while en route, arrived or driving.

**Start code.** `startCode` (4 digits) is on the customer's booking from assignment until the trip
starts. Show it prominently on the active-booking screen: the customer reads it to the driver at
pickup. Alternatively the customer taps **"My driver is here"** → `POST /driver-bookings/:id/confirm-arrival`
(`canConfirmArrival: true` tells you when) — either one lets the driver start. The trip **cannot**
start without one of them.

**Cancelling:** `POST /driver-bookings/:id/cancel { "reason": "…" }` (reason required). Before you
show the confirm dialog, read `cancellationFeeIfCancelledNow` from the booking and state it:

| When | Fee |
|---|---|
| No driver yet | free |
| Driver assigned, within `freeCancelMinutes`, or pickup more than `freeCancelBeforePickupMinutes` away | free |
| Driver assigned otherwise | `cancellationFee` |
| Driver on the way / arrived | `lateCancellationFee` |

`canCancel: false` once the trip has started — hide the button.

**Completion.** `final` carries the receipt: `lines` (may add `OVERTIME`, `WAITING`, `OVERNIGHT`,
and pass-through `EXPENSE_TOLL` / `EXPENSE_PARKING` the driver paid for the customer), `tax`,
`total`, `actualMinutes`, `waitingMinutes`. Then `canRate: true` →
`POST /driver-bookings/:id/rate { "rating": 1-5, "comment": "" }` (once; `409 DUPLICATE_RATING` after).

**Payment.** `paymentMethod` is `CASH` or `ONLINE`. Cash is collected by the driver at the end.
**Online collection is not wired to the gateway yet** — an `ONLINE` booking is recorded with a
pending payment that operations settle. Do not build a card/UPI step against these endpoints until
the payment endpoint is added.

### Report a problem / SOS (both apps)

`POST /support-cases { "bookingId": "…optional…", "category": "SAFETY", "description": "…" }`
— categories `SAFETY`, `ACCIDENT`, `VEHICLE_CONDITION`, `HARASSMENT`, `SUSPICIOUS_REQUEST`,
`LATE_ARRIVAL`, `NO_SHOW`, `FARE`, `PAYMENT`, `LOST_PROPERTY`, `OTHER`. `SAFETY`, `ACCIDENT` and
`HARASSMENT` open as `URGENT`. `GET /support-cases` lists the caller's own. The platform SOS (§8)
still applies during a trip — put both on the active-booking screen.

### Driver app

**Onboarding** — the driver already has a taxi driver account (phone verified). Search a Driver adds:

| Method | Path | |
|---|---|---|
| GET | `/driver-hire/profile` | `{ profile, agreement: { version, points[] } }`; `profile` is `null` before first submit |
| PUT | `/driver-hire/profile` | create / update |
| POST | `/driver-hire/online` | `{ "online": true }` — separate from the taxi online toggle |

```json
PUT /driver-hire/profile
{ "licenceNumber": "MP0920190012345", "licenceExpiry": "2029-05-31",
  "licenceDocument": "data:image/jpeg;base64,…",
  "transmissions": ["MANUAL", "AUTOMATIC"],
  "serviceTypes": ["NOW", "SCHEDULED", "HOURLY", "OUTSTATION", "EVENT"],
  "serviceLocationIds": [], "experienceYears": 6,
  "availabilitySlots": [ { "dayOfWeek": 1, "from": "08:00", "to": "20:00" } ],
  "acceptAgreement": true }
```

Show `agreement.points` and require the driver to accept before submitting. The profile goes to
`PENDING` for admin review; changing the licence later sends it back to review. Responses only
ever carry `licenceNumberLast4`. Missing fields → `422 PROFILE_INCOMPLETE` with `details.missing`.
Statuses: `PENDING`, `APPROVED`, `REJECTED` (`reviewNote` says why), `SUSPENDED`.
Going online needs `APPROVED`, the current agreement and an unexpired licence; drivers get push
reminders 30, 7 and 1 days before expiry and are taken offline when it lapses.

**Dashboard:**

| Method | Path | |
|---|---|---|
| GET | `/driver-hire/requests` | request cards for this driver |
| GET | `/driver-bookings?scope=active` / `past` | their bookings |
| GET | `/driver-bookings/:id` | full booking once assigned; `{ request }` card before |
| GET | `/driver-hire/earnings` | last 7 / 30 days, all time, pending payout, rating |

A **request card** shows only what is needed to decide: service type, time, duration, transmission,
`pickupArea` (coordinates rounded to ~1 km — **no address**), `fare.estimatedEarnings`, and
`offeredToYou` / `offerExpiresAt` when operations offered it to this driver specifically (show a
countdown; it lapses after ~2 min and counts as declined). The address, car and the customer's
first name appear after accepting. The driver never gets the customer's phone.

**Lifecycle** (all `POST /driver-bookings/:id/…`):

| Action | Body | Allowed from |
|---|---|---|
| `accept` | — | `REQUESTED` (NOW bookings need the driver online) |
| `decline` | `{ "reason": "" }` | `REQUESTED` |
| `en-route` | — | `DRIVER_ASSIGNED` |
| `location` | `{ latitude, longitude }` every 10–20 s | en route, arrived, started only |
| `arrived` | `{ latitude, longitude }` | `DRIVER_EN_ROUTE`, within 300 m of the pickup pin |
| `start` | `{ "otp": "1234" }` or `{}` if the customer confirmed in-app | `DRIVER_ARRIVED` |
| `complete` | `{ "cashCollected": true, "expenses": [ { "kind": "TOLL", "amount": 60, "note": "Bypass" } ] }` | `TRIP_STARTED` |
| `no-show` | — | `DRIVER_ARRIVED`, after `noShowAvailableAt` |
| `cancel` | `{ "reason": "…" }` | before start — puts the booking back for another driver |

| Error | Meaning |
|---|---|
| `409 BOOKING_TAKEN` | someone else accepted first, or it is offered to another driver — refresh the list |
| `409 DRIVER_BUSY` | it overlaps a booking you already hold |
| `403 DRIVER_NOT_ELIGIBLE` | message says why (transmission, licence expiry, service type, area, availability) |
| `422 INVALID_LOCATION` on arrived | too far; `details.distanceMeters` |
| `422 START_NOT_CONFIRMED` | no code entered and the customer has not confirmed |
| `422 INVALID_OTP` | wrong code; `details.attemptsRemaining` |
| `429 OTP_ATTEMPTS_EXCEEDED` | ask the customer to tap "My driver is here" instead |
| `409 INVALID_TRANSITION` | the booking moved on; `details.status` is the current one |

Expenses are only for tolls/parking the driver actually paid on the customer's behalf; they are
passed through at cost, with no commission or tax. Rate the customer after completion with
`POST /driver-bookings/:id/rate`.

**Pushes** (`notification_type`, booking id in `booking_id`): customer — `DRIVER_HIRE_DRIVER_ASSIGNED`,
`_DRIVER_EN_ROUTE`, `_DRIVER_ARRIVED`, `_TRIP_STARTED`, `_TRIP_COMPLETED`, `_DRIVER_RELEASED`,
`_CANCELLED_BY_DRIVER`, `_CANCELLED_BY_ADMIN`, `_EXPIRED`; driver — `DRIVER_HIRE_OFFER`,
`_CANCELLED_BY_CUSTOMER`, `_CANCELLED_BY_ADMIN`, `_LICENCE_EXPIRING`, `_PROFILE_APPROVED`,
`_PROFILE_REJECTED`, `_PROFILE_SUSPENDED`. Bodies never contain addresses or codes — fetch the
booking. There is no socket channel for this module yet; poll the booking while it is active.

## 10d. Vehicle categories, trip details, ride offers over REST, staying online

Added 29 Oct 2026 in answer to the app team's backend list.

### Vehicle categories and luggage (user app)

`GET /users/vehicle-types` now always returns a `category` on every vehicle type — group the
picker by it instead of guessing from the name:

| `category` | Meaning |
|---|---|
| `taxi` | normal cars (was `car` — old records are migrated) |
| `bike` | two-wheelers, including parcel bikes |
| `auto` | autos |
| `luxury` | luxury cars |
| `group` | Urbania / Traveller and other large vehicles |

New field `luggage_capacity` (bags; `0` = not set) sits next to `capacity` (seats).
For luxury cars, show `name`, `image`, `capacity`, `luggage_capacity` and `short_description`; the
price comes from the normal fare estimate (Set Prices). The admin fills these in per car.

### Trip details on a booking (user app)

`POST /rides` accepts three optional fields, either at the top level or inside `tripDetails`:

```json
{ "passengers": 3, "luggage": 2, "tripPurpose": "airport" }
// or
{ "tripDetails": { "passengers": 3, "luggage": 2, "purpose": "airport" } }
```

- `passengers`: whole number ≥ 1. Must not exceed the vehicle type's `capacity` (seats) when set.
- `luggage`: whole number ≥ 0. Must not exceed `luggage_capacity` when set.
- `tripPurpose` / `purpose`: one of `airport`, `business`, `wedding`, `outstation`.

A value that breaks a rule is a `400` with a readable message (e.g. *"This vehicle seats 4; choose a
bigger vehicle for 5 passengers"*) — show it and let the user pick a bigger vehicle.
The ride (`GET /rides/:rideId`), the driver's `rideRequest` payload, `GET /drivers/ride-offers`
and the accepted-ride payload all carry `tripDetails: { passengers, luggage, purpose }`
(`null` / `""` when not given).

### Accept / reject a ride offer over REST (driver app)

The socket `acceptRide` / `rejectRide` events still work. For the request overlay use REST — it
does not need an open socket:

| Method | Path | Result |
|---|---|---|
| POST | `/drivers/ride-offers/:rideId/accept` | `200 { rideId, room, status, liveStatus, acceptedAt }` |
| POST | `/drivers/ride-offers/:rideId/reject` | `200 { rideId, rejected: true }` |

Accept is still a race: `409` means another driver got it (or it was cancelled) — close the
overlay. `403` is the wallet minimum-balance rule. On success the driver also gets the usual
`rideAccepted` / `ride:state` socket events if a socket is open, and the rider is notified exactly
as with the socket path.

### Staying online (driver app)

A driver whose app goes silent is now taken **offline automatically** after 5 minutes: no socket
connected, and no location update or heartbeat in that time. Drivers on a ride are never touched.
They get a push `type: driver_auto_offline` ("You are offline") and must go online again.

While the app is in the background (socket closed), keep the driver online with:

```
POST /drivers/heartbeat        { "location": [longitude, latitude] }   // location optional
→ 200 { isOnline, isOnRide, lastSeenAt }
```

Call it every 1–2 minutes, e.g. from the background location task or when an FCM ride push wakes
the app. If it returns `isOnline: false`, show the driver they are offline.

### Vehicle families (no app change)

A ride only reaches drivers of the requested vehicle type, plus any types the admin lists under
**Supported vehicle types** on that vehicle type. Example: today Rudra is on "Go Parcel" (a delivery
type) and Kings on "Bike Go" (taxi), so they don't see each other's rides. The admin either moves
Rudra to "Bike Go", or adds "Go Parcel" to Bike Go's supported types.

## 10e. Map icons, luxury station / hourly / full day

Added 4 Nov 2026.

**Map icons (both apps).** `GET /users/vehicle-map-icons` (no login) →
`{ results: [ { vehicleTypeId, name, icon_types, map_icon } ] }`. Only active vehicle types that
have an icon are listed. `map_icon` is a URL or a base64 data URI.

**New trip purposes.** `POST /rides` also accepts `tripPurpose` values `station`, `hourly` and `day`:

```json
{ "tripPurpose": "hourly", "hours": 6 }
{ "tripPurpose": "day", "days": 2 }
```

- `station` is priced like any other point-to-point ride.
- `hours` (1–24) is required for `hourly`; `days` (1–30) is required for `day`.
- **For `hourly` and `day` the server calculates the fare and ignores `fare` from the app:** rate ×
  hours (or days), plus km above the allowance at `price_per_distance`, plus `service_tax`.
- `400` when the car has no rate for that package (*"This car is not available for hourly
  booking"*) or the booking is under its minimum (*"This car has a minimum booking of 4 hours"*).

`GET /users/set-prices` now returns `hourly_price`, `hourly_min_hours`, `hourly_included_km` (per
hour), `daily_price` and `daily_included_km` (per day), set under **Admin → Set Prices → Chauffeur
Packages**. A rate of `0` means the car isn't offered for that package. `tripDetails` on the ride and
in the driver's `rideRequest` now includes `hours` and `days`.

## 11. Support and chat (both apps)

**Tickets** — `user`, `driver`, `owner`:

| Method | Path |
|---|---|
| GET | `/support/titles` |
| POST | `/support/tickets` |
| GET | `/support/tickets/my` |
| GET | `/support/tickets/:ticketCode` |
| POST | `/support/tickets/:ticketCode/reply` |

**Live chat with admin** — `/chats/*`, whole router is authenticated (`admin`, `user`, `driver`):

| Method | Path |
|---|---|
| GET | `/chats/conversations` |
| GET | `/chats/messages/:conversationKey` |
| PATCH | `/chats/messages/:conversationKey/read` |
| POST | `/chats/messages` |
| DELETE | `/chats/messages/:conversationKey` |

Socket side: emit `chat:join {conversationKey}`, `chat:send {message, receiverRole, receiverId, conversationKey}`,
`chat:read {conversationKey}`. You're auto-joined to your participant room on connect, so incoming
messages arrive without joining anything.

**Careers** (public): `GET /careers/jobs`, `POST /careers/applications`, `POST /careers/upload`.

## 12. Push notifications

FCM via `firebase-admin` server-side. Register the token after login and on refresh:

- rider: `POST /users/fcm-token` `{ token, platform }`
- driver: `POST /drivers/fcm-token` (allowed while pending approval)

Driver ride-request push data payload:

```json
{ "type": "ride_request", "rideId": "...", "serviceType": "ride", "userId": "..." }
```

Treat push as a **wake-up, not a source of truth** — on tap, fetch `GET /rides/:rideId` (or
`/rides/active/me`) and drive the UI from that.

---

# PART B — DRIVER / PARTNER APP

## 13. Driver auth

| Method | Path | Body |
|---|---|---|
| POST | `/drivers/auth/send-otp` | `{ phone }` → `{ message, session, availableRoles }` |
| POST | `/drivers/auth/verify-otp` | `{ phone, otp, role? }` |
| POST | `/drivers/login` | `{ phone, password }` |
| POST | `/drivers/register` | direct register |
| GET | `/drivers/approval-status` | public — poll while pending |

**Multi-role is the thing to get right.** One phone number can be a driver *and* a fleet owner
*and* a bus driver. `send-otp` returns `availableRoles`. If there's more than one, `verify-otp`
returns:

```json
{ "success": true, "data": {
  "message": "OTP verified successfully. Multiple roles detected.",
  "needsRoleSelection": true,
  "availableRoles": ["driver", "owner"] } }
```

Show a role picker, then call `verify-otp` again with `{ phone, otp, role }` to get:

```json
{ "success": true, "data": { "message": "OTP verified successfully",
  "token": "ey...", "role": "driver", "driver": { } } }
```

```dart
Future<void> driverLogin(String phone, String otp, [String? role]) async {
  final r = await api.post('/drivers/auth/verify-otp',
      {'phone': phone, 'otp': otp, if (role != null) 'role': role});
  if (r['needsRoleSelection'] == true) {
    return showRolePicker(List<String>.from(r['availableRoles']));
  }
  await tokens.save(r['token'], r['role']);
  socket.connect(r['token']);
  routeByRole(r['role']);   // driver | owner | bus_driver | pooling_driver | service_center | service_center_staff
}
```

## 14. Driver onboarding wizard

Session-based, **unauthenticated** — you carry a `registrationId` between steps, no token yet.

| Step | Method | Path |
|---|---|---|
| 1 | POST | `/drivers/onboarding/send-otp` |
| 2 | POST | `/drivers/onboarding/verify-otp` → `registrationId` |
| 3 | GET | `/drivers/onboarding/signup-options` |
| 4 | PATCH | `/drivers/onboarding/role` |
| 5 | PATCH | `/drivers/onboarding/role-details` |
| 6 | PATCH | `/drivers/onboarding/personal` |
| 7 | PATCH | `/drivers/onboarding/referral` |
| 8 | PATCH | `/drivers/onboarding/vehicle` |
| 8b | POST | `/drivers/onboarding/vehicle/verify-rc` |
| 9 | PATCH | `/drivers/onboarding/documents` |
| 9b | POST | `/drivers/onboarding/documents/:documentKey/verify-license` |
| 10 | POST | `/drivers/onboarding/complete` |
| any | GET | `/drivers/onboarding/session/:registrationId` — **resume** |

Supporting catalogs: `GET /drivers/document-templates`, `GET /drivers/vehicle-field-templates`,
`GET /drivers/service-locations` — all public. The document templates tell you which documents are
required and their `documentKey`s; render the upload screen from that list rather than hardcoding.

**Persist `registrationId` to disk immediately.** Users abandon onboarding constantly; the session
endpoint is what lets them come back.

Pooling drivers have a parallel flow: `/drivers/pooling/onboarding/{send-otp, verify-otp,
session/:registrationId, details, complete, upload-image}`.

After `complete`, the account is pending until an admin approves. Poll `GET /drivers/approval-status`
or let them log in — `/drivers/me` works while pending (`allowPending`).

## 15. Going online and receiving rides

| Method | Path | Notes |
|---|---|---|
| PATCH | `/drivers/online` | `{ location: {lat,lng}, selfieImageUrl }` |
| PATCH | `/drivers/offline` | `{}` |

`goOnline` **will 400** if:
- no selfie was taken today → `"A selfie is required before going online today"` (one selfie per
  calendar day; upload via `/common/upload/image` first);
- the wallet balance is too low (non-fleet drivers only) — negative-balance drivers can't accept rides.

Handle both explicitly or your drivers will be stuck on a spinner.

Once online, the driver must have a **live socket** to get dispatched.

### Driver socket contract

Emit:

| Event | Payload |
|---|---|
| `locationUpdate` | `{ coordinates: {lat,lng} }` — every few seconds while online |
| `acceptRide` | `{ rideId }` |
| `rejectRide` | `{ rideId }` |
| `submitRideBid` | `{ rideId, bidFare }` |
| `ride:driver-location:update` | `{ rideId, coordinates, heading, speed }` — during an active ride |
| `ride:status:update` | `{ rideId, status, paymentMethod? }` |

Listen:

| Event | Meaning |
|---|---|
| `rideRequest` | new job offer (full payload below) |
| `rideRequestClosed` | offer withdrawn — someone else took it / cancelled / expired |
| `rideAccepted` | your accept won the race |
| `rideBidSubmitted` | your bid registered |
| `driver:wallet:updated` | `{ wallet, transaction }` after a completed ride |
| `ride:state`, `ride:status:updated`, `ride:driver-route:updated`, `ride:message:new` | shared with rider |

`rideRequest` payload:

```jsonc
{
  "rideId": "...", "type": "ride", "serviceType": "ride",
  "userId": "...", "user": { "id","name","phone","countryCode" },
  "pickupLocation": {"type":"Point","coordinates":[lng,lat]}, "pickupAddress": "...",
  "dropLocation": { }, "dropAddress": "...",
  "scheduledAt": null,
  "estimatedDistanceMeters": 8200, "estimatedDurationMinutes": 22,
  "vehicleTypeId": "...", "vehicleTypeIds": ["..."], "vehicleIconType": "car", "vehicleIconUrl": "...",
  "fare": 240, "baseFare": 240,
  "bookingMode": "normal", "pricingNegotiationMode": "none", "biddingStatus": "none",
  "bidding": { "enabled": false },     // or { enabled:true, baseFare, bidFloorFare, userMaxBidFare, bidCeilingMaxFare, bidStepAmount }
  "fareIncreaseWaitMinutes": 0, "nextFareIncreaseAt": null,
  "paymentMethod": "cash", "parcel": null, "intercity": null,
  "radius": 4000, "attempt": 1, "maxAttempts": 5,
  "acceptRejectDurationSeconds": 20, "expiresInSeconds": 20,
  "requestExpiresAt": "2026-08-25T10:00:20.000Z",
  "zoneId": "..."
}
```

Drive the accept/reject countdown off **`requestExpiresAt`** (absolute ISO timestamp), not
`expiresInSeconds` — the latter drifts with network latency.

```dart
void bindDriverSocket() {
  socket.on('rideRequest', (d) {
    final expiry = DateTime.parse(d['requestExpiresAt']);
    showOfferSheet(d, expiry);
  });
  socket.on('rideRequestClosed', (d) => dismissOffer(d['rideId']));

  // Socket-loss recovery: on cold start / app-resume / reconnect, call
  // GET /drivers/ride-offers -> { offers: [ <same payload as `rideRequest`> ] }
  // Any offer missed while the socket was down comes back here. Offers already
  // rejected, taken by another driver, or expired are omitted.
  socket.on('driver:wallet:updated', (d) => wallet.value = d['wallet']);

  Timer.periodic(const Duration(seconds: 4), (_) async {
    if (!isOnline) return;
    final p = await Geolocator.getCurrentPosition();
    socket.emit('locationUpdate', {'coordinates': {'lat': p.latitude, 'lng': p.longitude}});
    if (activeRideId != null) {
      socket.emit('ride:driver-location:update', {
        'rideId': activeRideId, 'coordinates': {'lat': p.latitude, 'lng': p.longitude},
        'heading': p.heading, 'speed': p.speed});
    }
  });
}
```

The server throttles its own writes (persists location only past ~25 m or 15 s; ride location past
~12 m or 4 s), so a 3–5 s client cadence is fine and won't hammer the DB. Use a foreground service
on Android — a killed socket means no jobs.

**Accepting is a race.** Multiple drivers get the same `rideRequest` in broadcast mode; only the
first `acceptRide` transaction wins, the rest get an `errorMessage`. Show "ride already taken",
don't treat it as a crash.

### Status progression (driver)

Either socket `ride:status:update` or `PATCH /rides/:rideId/status`. Allowed values:
`accepted` → `arriving` → `started` → `arrived` → `completed`.

Ask the rider for the **4-digit OTP** before `started` — it's on the ride payload.
On `completed`, the server settles the wallet and emits `driver:wallet:updated` with the commission
already deducted.

## 16. Driver money

| Method | Path | Notes |
|---|---|---|
| GET | `/drivers/wallet` | balance + transactions |
| POST | `/drivers/wallet/top-up` | direct |
| POST | `/drivers/wallet/top-up/razorpay/order` \| `/verify` | rate limited |
| POST | `/drivers/wallet/top-up/phonepe/order` , GET `/status/:merchantTransactionId` | |
| POST | `/drivers/wallet/withdrawals` | payout request → admin approves |
| POST | `/drivers/payments/qr` | generate a UPI QR to collect cash-alternative payment |
| GET | `/drivers/payments/qr/status` | poll until paid |
| GET | `/drivers/incentives` | incentive progress |
| POST | `/drivers/incentives/claim` | claim reward |

Bank/UPI verification before payouts: `POST /drivers/me/bank-details/verify`, `POST /drivers/me/upi/verify`.

The QR flow mirrors into the ride's `driverPaymentCollection` block, so the rider's screen updates
too. Poll `/payments/qr/status` while the QR sheet is open, stop when it leaves `pending`.

## 17. Driver profile and documents

| Method | Path | Notes |
|---|---|---|
| GET | `/drivers/me` | works while pending |
| PATCH | `/drivers/me` | `driver`, `owner` |
| DELETE | `/drivers/me` | hard delete |
| POST | `/drivers/me/delete-request` | request deletion |
| PATCH | `/drivers/vehicle` | update vehicle |
| PATCH | `/drivers/documents/:documentKey` | re-upload a document (pending allowed) |
| POST | `/drivers/documents/:documentKey/verify-{license,pan,gst,rc,bank}` | third-party verification |
| GET | `/drivers/notifications` | |
| GET | `/drivers/ride-offers` | open offers already sent to you — socket-loss recovery, see below |
| GET | `/drivers/scheduled-rides` | pre-booked rides |
| POST | `/drivers/scheduled-rides/:rideId/cancel` | |
| GET/POST/DELETE | `/drivers/emergency-contacts[/:contactId]` | |
| POST | `/drivers/sos` | `driver`, `owner` |

## 18. Fleet owner (`role: owner`)

| Method | Path |
|---|---|
| GET | `/drivers/fleet/dashboard` |
| GET/POST/PATCH/DELETE | `/drivers/fleet/drivers[/:driverId]` |
| GET/POST/PATCH/DELETE | `/drivers/fleet/vehicles[/:vehicleId]` |
| GET | `/drivers/fleet/zones` |
| GET/POST/PATCH/DELETE | `/drivers/fleet/pooling-vehicles[/:vehicleId]` |
| GET/POST/PATCH/DELETE | `/drivers/fleet/bus-services[/:id]` |
| GET | `/drivers/fleet/bus-bookings` , `/drivers/fleet/bus-bookings/calendar` |
| POST | `/drivers/fleet/bus-bookings/:id/cancel` |

## 19. Bus driver (`role: bus_driver`)

| Method | Path |
|---|---|
| GET | `/drivers/bus/seats` |
| GET | `/drivers/bus/bookings` |
| POST | `/drivers/bus/reservations` |
| GET | `/drivers/bus/live-trip` |
| POST | `/drivers/bus/live-trip/start` |
| PATCH | `/drivers/bus/live-trip/location` |
| PATCH | `/drivers/bus/live-trip/status` |
| PATCH | `/drivers/bus/schedules` |

Bus live-trip location is **REST polling** (`PATCH /bus/live-trip/location`), not the socket.
Post every 15–30 s while a trip is running.

## 20. Service center (`role: service_center` / `service_center_staff`)

| Method | Path |
|---|---|
| GET/POST/PATCH/DELETE | `/drivers/service-center/staff[/:staffId]` |
| GET | `/drivers/service-center/staff/:staffId/biometrics` |
| POST | `/drivers/service-center/staff/biometrics/enroll` |
| GET | `/drivers/service-center/bookings` |
| PATCH | `/drivers/service-center/bookings/:bookingId` |
| GET/PATCH | `/drivers/service-center/bookings/:bookingId/biometrics` |
| POST | `/drivers/service-center/bookings/:bookingId/biometrics/fingers` |
| DELETE | `/drivers/service-center/bookings/:bookingId/biometrics/fingers/:fingerCode` |
| POST | `/drivers/service-center/bookings/:bookingId/biometrics/verify` |
| GET/POST/PATCH/DELETE | `/drivers/service-center/vehicles[/:vehicleId]` |

Fingerprint capture needs external hardware/SDK — plan a platform channel, not a pure-Dart package.

## 21. Pooling driver (`role: pooling_driver`)

`GET /drivers/pooling/bookings` (works while pending) plus the onboarding endpoints in §14.
A pooling token is issued against a `PoolingVehicle`, not a `Driver` — the account also 403s if
`poolingEnabled` is false or the vehicle status is `inactive` / `maintenance`.

---

## 22. Admin API (not for the mobile apps)

~170 endpoints under `/admin/*` back the React web panel: dashboard, users, drivers, owners,
zones, service locations, vehicle types, set-prices, promos, banners, notifications, wallets,
withdrawals, reports, integration settings, support, careers, pooling, buses, rentals, safety
alerts, pharmacies, subscriptions. All require an `admin` token (`POST /admin/login`).

Skip these in Flutter unless you're building an admin app. If you do, the list is in
`Backend/src/modules/taxi/admin/routes/adminRoutes.js` and
`Backend/src/modules/taxi/admin/promotions/routes/promotionsRoutes.js`.

---

## 23. Build order

1. `ApiClient` + `TokenStore` + `SocketService` + error mapping — nothing else works without them.
2. Rider OTP auth → bootstrap → home.
3. Ride booking + live tracking (§5). **This is 60% of the app** — get `ride:state` right and the
   parcel, medicine and delivery screens are near-free.
4. Payments + wallet.
5. Driver auth + onboarding + online/offline + `rideRequest` handling.
6. Delivery / medicine (reuses §5 wholesale).
7. Student Ride (§8b) — students and saved locations first, then booking and OTP, then sharing and
   SOS. The OTP and share-link rules are enforced server-side, so build the UI to match them rather
   than assuming your own ordering.
8. Carpool (§10b) — vehicles, then publish, then search, then bookings. Self-contained; nothing else
   depends on it.
9. Rentals, buses, pooling — independent, ship them last.
10. Support, chat, notifications, SOS.

## 23b. Student Ride and Carpool gotchas

- **The student-ride pickup OTP is shown once.** It is in the booking response and nowhere else —
  not in ride detail, not in the timeline, not recoverable. Persist it in the app or call reissue.
- **The drop OTP does not exist until the ride starts.** Don't render a field for it before then.
- **Carpool seats are not held by a request.** Two passengers can request the same seat; only
  acceptance reserves it. `409 SEATS_UNAVAILABLE` on accept is a normal race.
- **`409 DUPLICATE_BOOKING` is usually your own double tap.** Treat it as success.
- **Carpool ride status and booking status are different fields with different values.** Conflating
  them is the easiest bug to write here.
- **Student-ride transitions are enforced.** Read `status` from the server rather than advancing a
  local state machine; a skipped step returns `409 INVALID_RIDE_STATUS`.
- **A share link dies when the ride completes**, even though its `expiresAt` is still in the future.
  Expect the public page to stop returning data on arrival.
- **Student ride `status` moves on its own now.** Don't merge the dispatch ride's status into it
  client-side — the server owns that mapping, and doing both will fight.
- **`otpBypassed` means the safety gate was skipped, not that something failed.** Surface it;
  don't treat it as an error state.
- **`driver` is `null`, never `{}`, when unassigned** — on both `/rides/:rideId` and the student
  ride payload. Branch on presence.
- **Don't fetch the dispatch ride to fill in driver details on a student ride.** The student
  payload carries them now; two polls per active ride was the old workaround.
- **Women-only carpool rides are invisible, not filtered.** They never appear in search for
  someone who cannot book them, so an empty result set is a legitimate outcome, and there is nothing
  client-side to filter.
- **A woman with no `gender` on her profile cannot use women-only rides** — not publish, not book.
  Prompt for it in the profile long before she reaches the carpool tab.
- **Carpool has no payment.** `NOT_REQUIRED` everywhere until the model is confirmed.
- **A new student cannot ride until an admin approves them.** Show `verificationStatus` on the
  student card; `403 STUDENT_NOT_VERIFIED` is expected, not a bug.
- **Editing a verified student's name, DOB, Aadhaar or school ID un-verifies them.** Warn first.
- **Parcel codes are not in `ride.otp` for the new flow.** Read `handover.codes` / `delivery:otp`.
  `ride.otp` for parcels becomes empty once enforcement is switched on.
- **A carpool host needs four approved documents before Offer Ride works.** Check
  `/carpool/documents/status` → `canPublish` before showing the publish form.
- **Never convert the carpool date/time to UTC before sending it.** The server does it; converting
  in the app as well moves every ride by 5½ hours.
- **`EXPIRED` is a carpool ride status the app must handle.** Unfiltered `my-offered-rides` and
  `my-bookings` return it; bucket it with cancelled, not upcoming.

## 24. Gotchas that will bite you

1. **Coordinates.** Requests take `{lat, lng}`; every response is GeoJSON `[lng, lat]`. One
   conversion helper, used everywhere.
2. **No token refresh.** 401 `jwt expired` = re-login. Build that path early.
3. **Base64 uploads only.** No `MultipartFile` anywhere in this API.
4. **Socket token is in `auth`, not headers.** Wrong placement = silent connection failure.
5. **`ride:rejoin-current` on every resume.** Otherwise a backgrounded app shows a stale ride.
6. **Driver socket = driver income.** No socket, no `rideRequest`. Foreground service on Android,
   and reconnect aggressively.
7. **Payment verify is mandatory.** Order alone doesn't credit anything.
8. **`vehicleTypeId` is a Mongo `_id`** from `/users/vehicle-types` — not the string `"car"`.
   `POST /rides` 400s without it.
9. **Selfie gate on going online.** Once per calendar day, checked server-side.
10. **Driver multi-role.** Handle `needsRoleSelection` or owners can't log in.
11. **`/promos/available` needs `service_location_id`** or it 400s.
12. **`messages` in `ride:state` is only the last 30.** Full history via `GET /rides/:rideId`.
13. **429s are real.** Back off on OTP, login, ride create, payment orders, available-drivers.
14. **`status` vs `liveStatus`.** History uses `status`; the live screen needs `liveStatus`
    (`arriving` = heading to pickup, `arrived` = at destination).
