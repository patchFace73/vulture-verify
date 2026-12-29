<?php
require getcwd().'/vendor/autoload.php';
$app = require getcwd().'/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$user = App\Models\User::firstOrCreate(['email'=>'synthetic@example.test'], ['name'=>'Compatibility fixture','password'=>bin2hex(random_bytes(32))]);
$user->email_verified_at = now(); $user->is_admin = true; $user->save();
$token = $user->createToken('local-compatibility')->accessToken;
file_put_contents('/tmp/vverify-2fauth/token', $token); chmod('/tmp/vverify-2fauth/token',0600);
echo json_encode(['user_created'=>true,'token_created'=>true,'php'=>PHP_VERSION]), "\n";
