<?php
array_shift($argv);
array_shift($argv);
$_SERVER['argv'] = $argv;
$_SERVER['argc'] = $argc = count($argv);
require $argv[0];
